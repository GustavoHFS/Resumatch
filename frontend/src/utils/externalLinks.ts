import type { MouseEvent } from 'react';
import { api } from '../api/client';

export function isLocalAppHost(): boolean {
  if (typeof window === 'undefined') return false;
  const { protocol, hostname } = window.location;
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!url) return;
  if (isLocalAppHost()) {
    try {
      await api.openExternalUrl(url);
      return;
    } catch {
      return;
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export function handleExternalLinkClick(event: MouseEvent<HTMLAnchorElement>, url: string): void {
  if (event.defaultPrevented) return;
  if (event.button !== 0) return;
  event.preventDefault();
  void openExternalUrl(url);
}
