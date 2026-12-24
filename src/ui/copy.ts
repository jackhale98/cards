import { app, inviteUrl } from '../app.svelte';

/** Copy a table's invite link, and say so (or, where the browser won't, what to send instead). */
export async function copyInvite(code: string) {
  try {
    await navigator.clipboard.writeText(inviteUrl(code));
    app.say('Invite link copied');
  } catch {
    app.say(`This browser wouldn’t copy the link — the table code is ${code}`);
  }
}
