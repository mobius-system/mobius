import { AUTH } from '../config';

export const medBuddyUrl = (process.env.MOBIUS_MEDBUDDY_URL || 'https://medbuddy.me/nutshellai').replace(/\/+$/, '');
export const medBuddyPartnerKey = (process.env.MOBIUS_MEDBUDDY_PARTNER_KEY || '').trim();
export const medBuddyOrigin = (process.env.MOBIUS_MEDBUDDY_REDIRECT_ORIGIN || 'https://cloud-17.agent-matrix.com').replace(/\/+$/, '');
export const medBuddyEnabled = AUTH.provider === 'supabase' && medBuddyPartnerKey.length >= 32;
