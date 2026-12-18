// Supabase connection for Foundly Tracker.
// The publishable key is meant to be public: the database's access rules (supabase/schema.sql)
// only let the emails in allowed_users read or change data. NEVER put a secret key here.
window.TRACKER_CONFIG = {
  SUPABASE_URL: 'https://crsgwrqulfxgkzehpbwj.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_2Gp7LXSFk0-CeO7s9JSmLw_DzNaqk0d',
};
