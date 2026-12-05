// Packs the band's segments into rows that fit the band's width, so a narrow
// terminal wraps between whole segments instead of squeezing each segment
// into a column of its own.

export type Segment = { text: string; color?: string }
export type PackedSegment = { text: string; color?: string; isCut: boolean }

export const SEP = '  ·  '

// The band holds no wide glyphs: `→` and `·` take one column each.
const width = (text: string): number => [...text].length

export const packRows = (segments: readonly Segment[], columns: number): PackedSegment[][] => {
  const rows: PackedSegment[][] = []
  let row: PackedSegment[] = []
  let used = 0
  for (const s of segments) {
    const own = width(s.text)
    if (row.length > 0 && used + width(SEP) + own <= columns) {
      row.push({ ...s, text: SEP + s.text, isCut: false })
      used += width(SEP) + own
      continue
    }
    if (row.length > 0) rows.push(row)
    row = [{ ...s, isCut: own > columns }]
    used = own
  }
  if (row.length > 0) rows.push(row)
  return rows
}
