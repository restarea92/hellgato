export function keyNumber(coordinates, size) {
  const { row, column } = coordinates ?? {};
  const { rows, columns } = size ?? {};
  if (![row, column, rows, columns].every(Number.isInteger) || rows < 1 || columns < 1 ||
      row < 0 || row >= rows || column < 0 || column >= columns) throw new Error('Invalid key coordinates or device size');
  return row * columns + column + 1;
}

export function squareImage(number, filled) {
  if (!Number.isInteger(number) || number < 1 || number > 255) throw new Error('Invalid key number');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" fill="black"/><rect x="16" y="16" width="112" height="112" fill="${filled ? '#26d8e0' : 'black'}" stroke="#26d8e0" stroke-width="6"/><text x="72" y="84" font-family="Arial" font-size="36" font-weight="bold" text-anchor="middle" fill="${filled ? 'black' : 'white'}">${number}</text></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
