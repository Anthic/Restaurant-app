import type { MailMessage } from './mail.transport';

const ROLE_LABEL: Record<string, string> = {
  MANAGER: 'a manager',
  KITCHEN: 'kitchen staff',
  WAITER: 'a waiter',
};

/** Names come from people: never let them become HTML. */
export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function inviteEmail(p: {
  name: string;
  inviter: string;
  restaurant: string;
  role: string;
  link: string;
  expiresAt: Date;
}): Omit<MailMessage, 'to'> {
  const role = ROLE_LABEL[p.role] ?? 'staff';
  const until = p.expiresAt.toUTCString();
  const text = [
    `Hi ${p.name},`,
    '',
    `${p.inviter} has invited you to join ${p.restaurant} as ${role}.`,
    '',
    'Choose your password and sign in:',
    p.link,
    '',
    `This link can be used once and expires on ${until}.`,
    'If you were not expecting this, you can ignore this email.',
  ].join('\n');

  const html = `<p>Hi ${esc(p.name)},</p>
<p>${esc(p.inviter)} has invited you to join <strong>${esc(p.restaurant)}</strong> as ${esc(role)}.</p>
<p><a href="${esc(p.link)}">Choose your password and sign in</a></p>
<p>This link can be used once and expires on ${esc(until)}.<br>If you were not expecting this, you can ignore this email.</p>`;

  return { subject: `Join ${p.restaurant} on Restaurant OS`, text, html };
}
