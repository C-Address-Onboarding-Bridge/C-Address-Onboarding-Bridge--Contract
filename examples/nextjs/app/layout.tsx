import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'C-Address Onboarding Bridge — Next.js example',
  description: 'Connect a Stellar wallet, preview the fee and fund a C-address on testnet.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: '2rem', maxWidth: 720 }}>
        {children}
      </body>
    </html>
  );
}
