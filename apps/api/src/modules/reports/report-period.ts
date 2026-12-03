import { BadRequestException } from '@nestjs/common';
export const VIETNAM_OFFSET_MS = 7 * 60 * 60 * 1000;
export function vietnamDate(date = new Date()): string {
  return new Date(date.getTime() + VIETNAM_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}
export function reportPeriod(
  fromInput?: string,
  toInput?: string,
  now = new Date(),
) {
  const parse = (input: string, end: boolean) => {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input);
    const date = new Date(dateOnly ? input + 'T00:00:00+07:00' : input);
    if (
      !Number.isFinite(date.getTime()) ||
      (dateOnly && vietnamDate(date) !== input)
    )
      throw new BadRequestException('Ngày báo cáo không hợp lệ.');
    return new Date(date.getTime() + (end ? (dateOnly ? 86400000 : 1) : 0));
  };
  const from = parse(
    fromInput ?? vietnamDate(new Date(now.getTime() - 29 * 86400000)),
    false,
  );
  const to = parse(toInput ?? vietnamDate(now), true);
  if (from >= to || to.getTime() - from.getTime() > 366 * 86400000)
    throw new BadRequestException('Chọn kỳ báo cáo hợp lệ, tối đa 366 ngày.');
  return { from, to };
}
