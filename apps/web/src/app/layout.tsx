import type { Metadata } from 'next';
import './globals.css';
import { EmotionRegistry } from '@/components/ui/emotion-registry';
import { Provider } from '@/components/ui/provider';

export const metadata: Metadata = {
  title: 'bmscore',
  description: 'Agentic operations platform',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // `suppressHydrationWarning` is required: the colour-mode provider sets a class
  // on <html> before React hydrates, which is a mismatch by construction.
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <EmotionRegistry>
          {/*
            Light by default, and `enableSystem={false}` so it stays light on a
            machine set to dark rather than following the OS. Passed here rather
            than edited into the generated provider snippet, so regenerating that
            snippet cannot quietly revert the app's choice. Dark is still
            reachable — nothing forces light, there is just no toggle yet.
          */}
          <Provider defaultTheme="light" enableSystem={false}>
            {children}
          </Provider>
        </EmotionRegistry>
      </body>
    </html>
  );
}
