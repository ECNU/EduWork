// What a figure is for decides how large it may be. Each purpose is the width
// the figure is scaled to (mm), the smallest font it may then show (pt), the
// largest its smallest font is scaled up to (pt), and the tallest page part it
// may take (mm); draw.io's 96 px stand for an inch. A free figure is not checked.
export const PURPOSES = {
  slide: { label: '16:9 幻灯片', mm: 338.7, minPt: 14, maxPt: 28, pageMm: 190.5 },
  document: { label: 'Word 文档版心', mm: 160, minPt: 7.5, maxPt: 10.5, pageMm: 247 },
  'paper-single': { label: '论文单栏', mm: 85, minPt: 6, maxPt: 9, pageMm: 247 },
  'paper-double': { label: '论文双栏', mm: 180, minPt: 6, maxPt: 9, pageMm: 247 },
  free: null,
}

