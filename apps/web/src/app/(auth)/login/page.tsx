import { ThemeSelect } from '@/components/shared/theme-select';
import Link from 'next/link';
import { Flame } from 'lucide-react';
import { LoginForm } from '@/features/auth/login-form';

export default function LoginPage() {
  return (
    <div className="grid min-h-screen bg-background text-foreground lg:grid-cols-2">
      {/* Left Column: Full-bleed Gym Photography */}
      <div className="theme-inverse relative hidden overflow-hidden lg:flex lg:flex-col lg:justify-between lg:p-12">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="https://images.unsplash.com/photo-1534438327276-14e5300c3a48?auto=format&fit=crop&w=1400&q=85"
          alt="Aura Gym"
          className="absolute inset-0 h-full w-full object-cover grayscale contrast-125"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-background via-background/60 to-black/40" />

        <div className="relative z-10">
          <Link href="/" className="inline-flex items-center gap-2">
            <Flame className="h-5 w-5 fill-brand text-brand" />
            <span className="font-heading text-xl font-bold tracking-wider uppercase text-foreground">
              AURA<span className="text-brand">GYM</span>
            </span>
          </Link>
        </div>

        <div className="relative z-10 max-w-md space-y-2">
          <h1 className="font-heading text-5xl leading-none font-bold uppercase text-foreground">
            BỨT PHÁ <span className="text-primary">GIỚI HẠN</span>
          </h1>
          <p className="text-xs leading-relaxed text-secondary-foreground">
            Kỷ luật, sức mạnh và sự bền bỉ — chào mừng bạn trở lại không gian
            tập luyện chuyên nghiệp tại Aura Gym.
          </p>
        </div>
      </div>

      {/* Right Column: Clean Login Form */}
      <div className="relative flex flex-col justify-center px-6 py-12 sm:px-12 lg:px-20">
        <div className="absolute right-4 top-4">
          <ThemeSelect compact />
        </div>
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-8">
            <Link
              href="/"
              className="mb-6 inline-flex items-center gap-2 lg:hidden"
            >
              <Flame className="h-5 w-5 fill-brand text-brand" />
              <span className="font-heading text-xl font-bold tracking-wider uppercase text-foreground">
                AURA<span className="text-brand">GYM</span>
              </span>
            </Link>

            <h2 className="font-heading text-3xl font-bold uppercase text-foreground">
              Đăng nhập
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Nhập email và mật khẩu để tiếp tục.
            </p>
          </div>

          <LoginForm />
        </div>
      </div>
    </div>
  );
}
