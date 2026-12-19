// Call analysis — Cloudflare Pages Function at /api/analyze-call
//
// The tracker sends a call transcript (Hindi, English or mixed) and the lead's basics. Claude reads it
// and returns a summary, the service they want, budget, timeline, a Hot / Warm / Cold rating, the next
// step and a follow-up date. The tracker saves the result on the lead; nothing is stored here.
// Only someone signed in to the tracker and on the team list (allowed_users) can use it.
//
// Settings (Cloudflare → foundly-tracker → Settings → Variables and secrets):
//   ANTHROPIC_API_KEY   Claude API key (Claude Console → API keys). Secret.
//   SUPABASE_URL        optional; defaults to the tracker's own database below

// Anthropic's official SDK and zod, packed into one file so Cloudflare installs nothing (tools/build-claude-sdk.sh).
import { Anthropic, betaZodOutputFormat, z } from '../../lib/vendor/claude-sdk.js';
import { SERVICES, FALLBACK } from '../../lib/leadbot-config.js';

// Public values, the same as public/config.js (the publishable key is meant to be public).
const SUPABASE_URL = 'https://crsgwrqulfxgkzehpbwj.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_2Gp7LXSFk0-CeO7s9JSmLw_DzNaqk0d';

const MODEL = 'claude-opus-5-5';
const MAX_TRANSCRIPT = 120000; // characters, roughly a two-hour call
const STAGES = ['New', 'Contacted', 'Meeting', 'Proposal', 'Almost Done', 'Won', 'Lost'];
const SERVICE_KEYS = [...SERVICES.map((s) => s.key), FALLBACK.key];

export const CallAnalysis = z.object({
  summary: z.string().describe('3 to 6 short lines in English: who they are, what they want, what was agreed'),
  service: z.enum(SERVICE_KEYS).describe('Which Foundly service this lead is mainly about'),
  requirement: z.string().describe('One line: what exactly they need, in English'),
  budget: z.string().nullable().describe('Budget as the client said it, e.g. "around 2 lakh"; null if not discussed'),
  budgetAmount: z.number().nullable().describe('Budget in rupees as a plain number, e.g. 200000; the middle of a range; null if not discussed'),
  timeline: z.string().nullable().describe('When they want it, e.g. "before March"; null if not discussed'),
  rating: z.enum(['Hot', 'Warm', 'Cold']),
  ratingReason: z.string().describe('One sentence: why this rating'),
  nextStep: z.string().describe('The next concrete action for the Foundly team'),
  followUpDate: z.string().nullable().describe('Date to follow up, YYYY-MM-DD; null if none is sensible'),
  suggestedStage: z.enum(STAGES).describe('Lead stage after this call'),
  concerns: z.array(z.string()).describe('Doubts or objections the client raised; empty if none'),
});

const SYSTEM = `You help Foundly, a small Indian software and digital agency, judge sales calls with leads.

Foundly offers: ${SERVICES.map((s) => s.label).join('; ')}.

You get the transcript of one phone call between someone at Foundly and a lead. Transcripts come from automatic speech-to-text, so expect Hindi, English and Hinglish mixed together, in Devanagari or Roman script, with misheard words and no speaker names. Work out who is who from context. Read amounts the Indian way (1 lakh = 100,000; 1 crore = 10,000,000).

Fill in every field. Write in plain English, even when the call was in Hindi. Use only what was said in the call and the lead details given; when something was not discussed, use null instead of guessing.

Rating:
- Hot: a clear need, and budget or timeline is close to ready; they want a meeting, a proposal or a price soon.
- Warm: a real need but not urgent, or budget or decision is unclear; worth following up.
- Cold: just asking, no budget, wrong fit for Foundly, not interested, or the call did not really happen (wrong number, no answer, a few words only).

Suggested stage, from: New, Contacted, Meeting, Proposal, Almost Done, Won, Lost. "Contacted" if they talked but nothing was fixed; "Meeting" if a meeting or demo was agreed; "Proposal" if Foundly is to send a quote or proposal; "Lost" only if they clearly said no. Never move a lead backwards from its current stage unless they clearly said no.

Follow-up date: the date they asked to be called back, or the day before an agreed meeting, or otherwise 2 working days after the call date for Hot and Warm leads. For Cold leads, null unless they asked for a call later.`;

export async function onRequestPost({ request, env }) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: 'Call analysis is not set up yet: add ANTHROPIC_API_KEY in Cloudflare.' }, 503);
  if (!(await isTeamMember(request, env))) return json({ error: 'Please sign in to the tracker again.' }, 401);

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'Bad request' }, 400); }
  const transcript = String(body.transcript || '').trim();
  if (transcript.length < 30) return json({ error: 'The transcript is too short to judge.' }, 400);
  if (transcript.length > MAX_TRANSCRIPT) return json({ error: `The transcript is too long (over ${MAX_TRANSCRIPT.toLocaleString('en-IN')} characters). Paste one call at a time.` }, 400);
  const lead = body.lead || {};
  const facts = [
    `Lead name: ${clip(lead.name) || 'unknown'}`,
    lead.requirement && `What we had noted they need: ${clip(lead.requirement)}`,
    lead.source && `Where the lead came from: ${clip(lead.source)}`,
    `Current stage: ${STAGES.includes(lead.stage) ? lead.stage : 'New'}`,
    `Date of the call: ${/^\d{4}-\d{2}-\d{2}$/.test(body.callDate || '') ? body.callDate : istToday()}`,
  ].filter(Boolean).join('\n');

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let msg;
  try {
    msg = await client.beta.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default', // if Claude declines, the API retries on a suitable other model
      output_config: { effort: 'medium', format: betaZodOutputFormat(CallAnalysis) },
      system: SYSTEM,
      messages: [{ role: 'user', content: `${facts}\n\n<transcript>\n${transcript}\n</transcript>` }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: 'The Claude API key in Cloudflare is not valid.' }, 502);
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'Too many requests to Claude just now. Try again in a minute.' }, 429);
    if (e instanceof Anthropic.APIError) return json({ error: `Claude could not read this call (${e.status || 'error'}). Try again.` }, 502);
    throw e;
  }
  if (msg.stop_reason === 'refusal') return json({ error: 'Claude would not analyse this transcript.' }, 422);
  if (msg.stop_reason === 'max_tokens' || !msg.parsed_output) return json({ error: 'Claude did not finish the analysis. Try again.' }, 502);

  const a = msg.parsed_output;
  if (a.followUpDate && !/^\d{4}-\d{2}-\d{2}$/.test(a.followUpDate)) a.followUpDate = null;
  if (a.budgetAmount != null && !(a.budgetAmount > 0)) a.budgetAmount = null;
  return json({ analysis: a, model: msg.model });
}

// Signed in, and on the team list: ask the database with the person's own sign-in.
async function isTeamMember(request, env) {
  const auth = request.headers.get('authorization') || '';
  if (!/^Bearer\s+\S+$/.test(auth)) return false;
  const res = await fetch(`${(env.SUPABASE_URL || SUPABASE_URL).replace(/\/$/, '')}/rest/v1/rpc/am_i_allowed`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: auth, 'Content-Type': 'application/json' },
    body: '{}',
  });
  return res.ok && (await res.json()) === true;
}

const json = (o, status = 200) => Response.json(o, { status });
const clip = (s) => String(s || '').slice(0, 300);
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
