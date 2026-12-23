// Small line marks for coins and networks, so that a coin or network is recognised before its name is read. Drawn here,
// one colour, decorative: the name always stands beside them.
const SVG = 'http://www.w3.org/2000/svg';
const RING = 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18z';
/** [line paths, filled paths] on a 24 × 24 grid. */
const MARKS = {
  USDT: [[RING, 'M8 8.2h8M12 8.2v8.6M12 10.6c3 0 5 .6 5 1.4s-2 1.4-5 1.4-5-.6-5-1.4 2-1.4 5-1.4z'], []],
  USDC: [[RING, 'M14.6 9.8c-.3-1-1.3-1.6-2.6-1.6-1.5 0-2.6.7-2.6 1.8 0 1.2 1 1.6 2.6 2s2.6.9 2.6 2-1.1 1.9-2.6 1.9c-1.4 0-2.4-.6-2.7-1.7M12 6.6v10.8'], []],
  BTC: [[RING, 'M9.6 8h3.3a1.95 1.95 0 0 1 0 3.9H9.6zM9.6 11.9h3.9a2.05 2.05 0 0 1 0 4.1H9.6zM11 6.6V8M13 6.6V8M11 16v1.4M13 16v1.4'], []],
  LTC: [[RING, 'M12.6 7l-2.3 9.6h5M8.7 13.6l5.6-2.2'], []],
  ETH: [[], ['M12 2.6l5.8 9.6L12 15.6l-5.8-3.4z', 'M6.2 13.8L12 21.4l5.8-7.6-5.8 3.4z']],
  SOL: [[], ['M7.6 5.6h12l-2.8 3h-12z', 'M4.8 10.5h12l2.8 3h-12z', 'M7.6 15.4h12l-2.8 3h-12z']],
  BNB: [[], ['M12 9.5l2.5 2.5-2.5 2.5L9.5 12z', 'M12 3.2l5.3 5.3-1.8 1.8L12 6.8l-3.5 3.5-1.8-1.8z', 'M12 20.8l5.3-5.3-1.8-1.8-3.5 3.5-3.5-3.5-1.8 1.8z', 'M5 10.2L6.8 12 5 13.8 3.2 12z', 'M19 10.2l1.8 1.8-1.8 1.8-1.8-1.8z']],
  TRX: [['M4 4.8l12.6 2.6L20.4 11l-9 9.6zM4 4.8l7.8 7L20.4 11M11.8 11.8l-.4 8.8M11.8 11.8l4.8-4.4'], []],
  TON: [[RING, 'M7.6 8.6h8.8L12 16.6zM12 8.6v8'], []],
  base: [[], ['M12 3a9 9 0 1 1-8.9 10.4h11.3v-2.8H3.1A9 9 0 0 1 12 3z']],
  arbitrum: [['M12 2.8l8 4.6v9.2l-8 4.6-8-4.6V7.4zM8.4 16l3.6-8.4 3.6 8.4M10.4 13.4h3.2'], []],
};
const OF_NETWORK = { ethereum: 'ETH', bsc: 'BNB', tron: 'TRX', ton: 'TON', solana: 'SOL', bitcoin: 'BTC', litecoin: 'LTC' };

export function svgOf(lines, fills = [], cls = 'tu-mark') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  for (const [paths, kind] of [[lines, 'line'], [fills, 'fill']]) {
    for (const d of paths) {
      const p = document.createElementNS(SVG, 'path');
      p.setAttribute('d', d);
      p.setAttribute('class', kind);
      svg.append(p);
    }
  }
  return svg;
}
/** The mark of a coin's symbol or a network's id; a plain ring for one that has none here. */
export const markOf = (id) => svgOf(...(Object.hasOwn(MARKS, OF_NETWORK[id] ?? id) ? MARKS[OF_NETWORK[id] ?? id] : [[RING], []]));
export const checkMark = () => svgOf([RING, 'M8 12.3l2.7 2.7L16 9.6'], [], 'tu-check');
export const noticeMark = () => svgOf(['M12 4l9 15.6H3zM12 10v4.4M12 16.9v.3'], [], 'tu-notice');
