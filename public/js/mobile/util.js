// Small stateless UI/format helpers for the mobile app.

import { elements } from './state.js?v=61';

export function showToast(message, type = 'success') {
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  elements.toastContainer.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

export function formatTime(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function generateSessionId() {
  return crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

// Share a link the way the phone does it best: the store apps' own share sheet
// (@capacitor/share — the web view's navigator.share is missing on Android and patchy on
// iOS, and only builds that carry the plugin report it available), then the browser's share
// sheet (Instagram/TikTok/WhatsApp live there), then copy-the-link.
export async function shareLink({ title, text, url, dialogTitle = 'Share' }) {
  const cap = window.Capacitor;
  if (cap?.isNativePlatform?.() && cap.isPluginAvailable?.('Share')) {
    try { await cap.Plugins.Share.share({ title, text, url, dialogTitle }); return; }
    catch (err) { if (/cancel/i.test(String(err?.message || err))) return; }
  }
  if (navigator.share) {
    try { await navigator.share({ title, text, url }); return; }
    catch (err) { if (err?.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast('Link copied — paste it anywhere', 'success');
  } catch {
    prompt('Copy this link:', url);
  }
}
