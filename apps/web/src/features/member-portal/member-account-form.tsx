'use client';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Gender, type MemberDetail } from '@gym/contracts';
import { useAuthStore } from '@/stores/auth-store';
import { apiClient } from '@/services/api-client';
import { DataState } from '@/components/shared/data-state';
import { useToast } from '@/components/ui/toast';
import { formatDateVi } from '@/lib/formatters';
import {
  useMemberFormGuard,
  MemberHeading,
  memberInput,
  memberButton,
  memberPanel,
} from './member-ui';
export function MemberAccountForm({
  password = false,
}: {
  password?: boolean;
}) {
  const { user, setUser } = useAuthStore();
  const router = useRouter();
  const { showToast } = useToast();
  const profile = useQuery({
    queryKey: ['member-profile', user?.id],
    enabled: !password,
    queryFn: ({ signal }) =>
      apiClient<MemberDetail>('/members/me', { signal, skipCache: true }),
  });
  const [phone, setPhone] = useState<string | null>(null),
    [gender, setGender] = useState<Gender | null>(null),
    [currentPassword, setCurrent] = useState(''),
    [newPassword, setNew] = useState(''),
    [confirmPassword, setConfirm] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const inFlight = useRef(false);
  const dirty = password
    ? !!(currentPassword || newPassword || confirmPassword)
    : (phone !== null && phone !== (profile.data?.phone ?? '')) ||
      (gender !== null && gender !== profile.data?.gender);
  const allowLeave = useMemberFormGuard(dirty);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (inFlight.current) return;
    setError('');
    if (
      password &&
      (newPassword.length < 8 || newPassword !== confirmPassword)
    ) {
      setError(
        newPassword.length < 8
          ? 'Mật khẩu mới cần ít nhất 8 ký tự.'
          : 'Mật khẩu xác nhận không khớp.',
      );
      return;
    }
    if (!user) return;
    inFlight.current = true;
    setBusy(true);
    try {
      if (password) {
        await apiClient.post('/users/' + user.id + '/change-password', {
          currentPassword,
          newPassword,
        });
        setCurrent('');
        setNew('');
        setConfirm('');
      } else {
        const saved = await apiClient.patch<MemberDetail>('/members/me', {
          phone: phone ?? profile.data?.phone ?? '',
          gender: gender ?? profile.data?.gender,
        });
        setUser({ ...user, phone: saved.phone });
        await profile.refetch();
      }
      showToast(password ? 'Đã đổi mật khẩu.' : 'Đã lưu hồ sơ.');
      allowLeave();
      router.push('/dashboard/member/account');
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Không thể lưu thay đổi. Vui lòng thử lại.',
      );
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="mx-auto max-w-xl">
      <MemberHeading
        title={password ? 'Đổi mật khẩu' : 'Hồ sơ cá nhân'}
        back="/dashboard/member/account"
      />
      {!password && (
        <DataState
          variant="profile"
          loading={profile.isPending}
          error={profile.isError ? 'Không thể tải hồ sơ.' : ''}
          onRetry={() => void profile.refetch()}
        />
      )}{' '}
      {(password || profile.data) && (
        <form onSubmit={(event) => void submit(event)} className="space-y-5">
          {password ? (
            <>
              <label className="block space-y-2">
                <span>Mật khẩu hiện tại</span>
                <input
                  required
                  autoComplete="current-password"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrent(e.target.value)}
                  className={memberInput}
                />
              </label>
              <label className="block space-y-2">
                <span>Mật khẩu mới</span>
                <input
                  required
                  autoComplete="new-password"
                  minLength={8}
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNew(e.target.value)}
                  className={memberInput}
                />
              </label>
              <label className="block space-y-2">
                <span>Nhập lại mật khẩu mới</span>
                <input
                  required
                  autoComplete="new-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirm(e.target.value)}
                  className={memberInput}
                />
              </label>
              <p className="text-sm text-muted-foreground">Ít nhất 8 ký tự.</p>
            </>
          ) : (
            <>
              <div className={memberPanel + ' space-y-4 p-4'}>
                {[
                  ['Họ và tên', profile.data?.fullName],
                  ['Email', profile.data?.email],
                  [
                    'Ngày sinh',
                    profile.data?.dateOfBirth
                      ? formatDateVi(profile.data.dateOfBirth)
                      : 'Chưa cập nhật',
                  ],
                ].map(([label, value]) => (
                  <div key={label}>
                    <p className="text-sm text-muted-foreground">{label}</p>
                    <p className="mt-1 break-words">{value}</p>
                  </div>
                ))}
                <p className="border-t border-line-tint/5 pt-3 text-sm leading-6 text-muted-foreground">
                  Cần đổi thông tin định danh hoặc ảnh nhận diện? Liên hệ lễ tân
                  tại quầy.
                </p>
              </div>
              <label className="block space-y-2">
                <span>Số điện thoại</span>
                <input
                  type="tel"
                  autoComplete="tel"
                  value={phone ?? profile.data?.phone ?? ''}
                  onChange={(e) => setPhone(e.target.value)}
                  className={memberInput}
                />
              </label>
              <label className="block space-y-2">
                <span>Giới tính</span>
                <select
                  value={gender ?? profile.data?.gender ?? ''}
                  onChange={(e) => setGender(e.target.value as Gender)}
                  className={memberInput}
                >
                  <option value="" disabled>
                    Chưa cập nhật
                  </option>
                  <option value="MALE">Nam</option>
                  <option value="FEMALE">Nữ</option>
                  <option value="OTHER">Khác</option>
                </select>
              </label>
            </>
          )}
          {error && (
            <p role="alert" className="text-sm leading-6 text-status-danger">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className={memberButton + ' w-full'}
          >
            {busy ? 'Đang lưu…' : 'Lưu thay đổi'}
          </button>
        </form>
      )}
    </section>
  );
}
