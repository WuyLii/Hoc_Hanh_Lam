import React from 'react';

interface LogoProps {
  className?: string;
  size?: number;
}

export const Logo: React.FC<LogoProps> = ({ className = 'w-11 h-11', size }) => {
  return (
    <div
      className={`relative rounded-full overflow-hidden shrink-0 shadow-sm border-2 border-[#1A1A1A] bg-[#F5EFE0] flex items-center justify-center ${className}`}
      aria-label="Logo WLDT - Học Hành Lắm"
    >
      <img
        src="/assets/aistudio/image_6053c4a3.png"
        alt="Logo WLDT - Học Hành Lắm"
        width={size || 44}
        height={size || 44}
        className="w-full h-full object-cover object-center scale-[1.48]"
        referrerPolicy="no-referrer"
      />
    </div>
  );
};
