// Lead bot settings: which WhatsApp message each kind of lead gets.
// Used by functions/api/meta-webhook.js. Edit, commit and push to change them.
//
// How a lead's service is chosen: every word the client gave us (form answers, their WhatsApp
// message, the ad or campaign name) is checked against each service's keywords. The service with
// the most matches wins; on a tie the one higher in this list wins. No match → FALLBACK.
//
// "template" is the name of a WhatsApp message template you created and Meta approved
// (WhatsApp Manager → Message templates). Each template's body must have exactly one
// variable, {{1}}, which is filled with the client's first name. Add the brochure or link
// in the template itself (a document header or a button).

export const SERVICES = [
  {
    key: 'erp',
    label: 'ERP / CRM software',
    template: 'erp_details',
    keywords: ['erp', 'crm', 'software', 'billing', 'inventory', 'stock', 'gst', 'accounting', 'hrms', 'payroll', 'invoice', 'invoicing', 'सॉफ्टवेयर', 'बिलिंग'],
  },
  {
    key: 'app',
    label: 'Mobile app',
    template: 'app_details',
    keywords: ['app', 'apps', 'android', 'ios', 'iphone', 'play store', 'playstore', 'app store', 'mobile application', 'ऐप', 'एप'],
  },
  {
    key: 'website',
    label: 'Website',
    template: 'website_details',
    keywords: ['website', 'web site', 'webpage', 'landing page', 'ecommerce', 'e-commerce', 'online store', 'shopify', 'wordpress', 'वेबसाइट'],
  },
  {
    key: 'marketing',
    label: 'Digital marketing',
    template: 'digital_marketing_details',
    keywords: ['marketing', 'digital marketing', 'seo', 'social media', 'instagram', 'facebook ads', 'google ads', 'meta ads', 'ads', 'branding', 'reels', 'promotion', 'मार्केटिंग'],
  },
];

export const FALLBACK = { key: 'general', label: 'General enquiry', template: 'foundly_intro' };

// Language code the templates were created in (WhatsApp Manager shows it, e.g. en, en_US, hi).
export const TEMPLATE_LANGUAGE = 'en';

// Numbers given without a country code are treated as Indian.
export const DEFAULT_COUNTRY_CODE = '91';
