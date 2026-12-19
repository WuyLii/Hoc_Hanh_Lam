import React from 'react';

interface LogoProps {
  className?: string;
  size?: number;
}

export const Logo: React.FC<LogoProps> = ({ className = 'w-11 h-11', size }) => {
  return (
    <div
      className={`relative rounded-lg overflow-hidden shrink-0 shadow-sm border-2 border-[#1A1A1A] bg-[#F4EDE0] flex items-center justify-center ${className}`}
      aria-label="Logo WLDT - Học Hành Lắm"
    >
      <img
        src="/assets/wldt-logo-256.png"
        alt="Logo WLDT - Học Hành Lắm"
        width={size || 44}
        height={size || 44}
        className="w-full h-full object-contain block"
        referrerPolicy="no-referrer"
      />
    </div>
  );
};
