// Whose goods a business distributes. It decides which files the business can upload and which pages it sees.
// 'both' = one business that distributes Cadbury and Britannia: it uploads both companies' files and keeps
// each company's stock separately.
export const COMPANIES = { cadbury: 'Cadbury', britannia: 'Britannia', both: 'Cadbury and Britannia' };
export const DEFAULT_COMPANY = 'cadbury';
// the companies whose goods are actually bought and sold (not 'both')
export const BRANDS = ['cadbury', 'britannia'];
export const companyOf = v => (Object.hasOwn(COMPANIES, v) ? v : null);
/** The companies a business's setting covers: 'both' → ['cadbury', 'britannia']. */
export const brandsIn = v => (v === 'both' ? [...BRANDS] : [companyOf(v) || DEFAULT_COMPANY]);
