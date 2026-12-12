import type { Season, SeasonBlend } from '../../services/scene'

export function mixColor(start: number, end: number, progress: number): number {
  const channel = (shift: number) => {
    const a = (start >> shift) & 255, b = (end >> shift) & 255
    return Math.round(a + (b - a) * progress)
  }
  return (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

const INDEX: Record<Season, number> = { spring: 0, summer: 1, autumn: 2, winter: 3 }
type Stops = number | [spring: number, summer: number, autumn: number, winter: number]

/** SVG 原画的浅色与深色四季色板。单色表示该主题下全年共用。 */
const SVG_COLORS: Record<string, [light: Stops, dark: Stops]> = {
  'hill-back': [[0xe7eee0, 0xe7eee0, 0xeeecd9, 0xebefe8], 0x1b241e],
  'hill-mid': [[0xdbe7d1, 0xdbe7d1, 0xe4e3c7, 0xe0e6dc], 0x1f2a22],
  'far-tree': [[0xc4d6b9, 0xc4d6b9, 0xd6c393, 0xc3cfc0], 0x18211b],
  'ground-top': [[0xcfe1c2, 0xc6dcb7, 0xd7ddb9, 0xdde4d8], [0x243427, 0x243427, 0x2c3226, 0x262c27]],
  'ground-bottom': [[0xbcd3ae, 0xb1cca1, 0xc6cea4, 0xcbd4c6], [0x1b261e, 0x1b261e, 0x21271d, 0x1d221e]],
  'grass-0': [[0xa3cd8a, 0x86b873, 0xa8bf7c, 0xa9b8a0], [0x4c7048, 0x4c7048, 0x6b7a4c, 0x55604f]],
  'grass-1': [[0x8cbe78, 0x6fa463, 0xc6bf78, 0xb8b496], [0x3f6040, 0x3f6040, 0x7d7748, 0x625f4c]],
  'grass-2': [[0xbddba2, 0x9cc786, 0x93b06e, 0x97aa90], [0x5a7f52, 0x5a7f52, 0x59704a, 0x4b5948]],
  'canopy-0': [[0x92b66e, 0x5a9558, 0xc97a3f, 0xad8761], [0x54734b, 0x3a6339, 0x84522d, 0x715a46]],
  'canopy-1': [[0xa3c279, 0x6fa865, 0xe0a24b, 0xbb9873], [0x627d50, 0x467346, 0x9a7036, 0x81644b]],
  'canopy-2': [[0xbfda94, 0x8dbf7b, 0xefc46a, 0xcfad82], [0x779259, 0x548352, 0xab8a45, 0x917454]],
  shrub: [[0x86ad78, 0x86ad78, 0xc08a58, 0x6f8e69], [0x46663f, 0x46663f, 0x7a5a3a, 0x3d5539]],
  'shrub-hl': [[0xa3c58f, 0xa3c58f, 0xd6a66a, 0x82a07b], [0x557a4c, 0x557a4c, 0x8c6a45, 0x4a6445]],
  fur: [[0xc4ae95, 0xc4ae95, 0xc4ae95, 0xddd2c4], 0x8f7d6a],
}

export function svgSeasonColors({ from, to, progress }: SeasonBlend, dark: boolean): Record<string, string> {
  const style: Record<string, string> = {}
  for (const [name, pair] of Object.entries(SVG_COLORS)) {
    const stops = pair[dark ? 1 : 0]
    const color = typeof stops === 'number' ? stops : mixColor(stops[INDEX[from]]!, stops[INDEX[to]]!, progress)
    style[`--${name}`] = `#${color.toString(16).padStart(6, '0')}`
  }
  return style
}
