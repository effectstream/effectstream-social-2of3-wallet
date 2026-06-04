console.log('[login-2of3] main.ts loaded');

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
if (!CLIENT_ID || CLIENT_ID.startsWith('YOUR_CLIENT_ID')) {
  console.warn(
    '[login-2of3] VITE_GOOGLE_CLIENT_ID is not configured. ' +
      'Copy .env.example to .env and fill in your Google OAuth Web client ID.',
  );
} else {
  console.log('[login-2of3] client ID loaded:', CLIENT_ID.slice(0, 12) + '…');
}

try {
  const { boot } = await import('./ui');
  console.log('[login-2of3] ui module loaded');
  await boot();
  console.log('[login-2of3] boot complete');
} catch (err) {
  console.error('[login-2of3] boot failed:', err);
  const status = document.getElementById('status-a');
  if (status) {
    status.textContent = `Boot failed: ${(err as Error).message}`;
    status.style.color = 'red';
  }
}
