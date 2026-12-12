import type { ServiceIcon } from '../shared/services.ts';

export function serviceTile(icon: ServiceIcon, accountNumber?: number): HTMLSpanElement {
  const tile = document.createElement('span');
  tile.className = 'tile';
  tile.setAttribute('aria-hidden', 'true');
  tile.style.setProperty('--brand', icon.color);
  if (accountNumber) tile.dataset.account = String(accountNumber);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'glyph-' + icon.paint);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', icon.glyph);
  svg.append(path);
  tile.append(svg);
  return tile;
}
