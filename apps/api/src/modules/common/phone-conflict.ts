import { ConflictException } from '@nestjs/common';

/** Covers Prisma native and driver-adapter representations of the DB phone constraint. */
export function rethrowPhoneConflict(error: unknown): void {
  const seen = new Set<object>();
  const visit = (
    value: unknown,
    depth = 0,
    uniqueConstraint = false,
  ): boolean => {
    if (!value || typeof value !== 'object' || depth > 6 || seen.has(value))
      return false;
    seen.add(value);
    const record = value as Record<string, unknown>;
    const isUnique =
      uniqueConstraint || record.code === 'P2002' || record.code === '23505';
    const details = [
      record.message,
      record.constraint,
      record.constraint_name,
      record.target,
    ]
      .flat()
      .filter((part): part is string => typeof part === 'string')
      .join(' ');
    if (
      isUnique &&
      (details.includes('account_phone_reservations') || /phone/i.test(details))
    )
      return true;
    return ['cause', 'meta', 'driverAdapterError', 'originalError'].some(
      (key) => visit(record[key], depth + 1, isUnique),
    );
  };
  if (visit(error))
    throw new ConflictException(
      'Số điện thoại đã được sử dụng bởi tài khoản khác.',
    );
}
