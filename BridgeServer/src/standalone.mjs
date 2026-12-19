/**
 * Standalone CLI launcher for Levity Bridge Server.
 * Prints pairing URL, Tailscale IP, and startup diagnostics.
 */
import { startBridgeMain } from './sidecar-entry.mjs';

startBridgeMain().catch((err) => {
  console.error('[LevityBridge] Fatal startup error:', err);
  process.exit(1);
});
