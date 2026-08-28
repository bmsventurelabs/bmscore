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
            `enableSystem` is now on, because "system" is one of the three answers the
            appearance settings offer — with it off, choosing it would silently mean
            light. `defaultTheme="light"` is what a person who has never chosen gets,
            which is deliberately not "system": a brand-new account should look the
            same to everybody who is being shown it, and following the OS makes a
            first screenshot depend on the machine that took it.

            Passed here rather than set inside the provider, so the two colour-mode
            decisions — which themes exist, and which one a new account gets — stay in
            one place. (This used to say "rather than edited into the generated provider
            snippet". `provider.tsx` is hand-written now and applies `theme/system.ts`;
            it is no longer regenerable.)

            The *stored* preference is applied by `ThemeSync` inside the app shell,
            not here: this layout renders for signed-out pages too, and reading a
            profile to render the sign-in form would be a request nobody asked for.
          */}
          <Provider defaultTheme="light" enableSystem>
            {children}
          </Provider>
        </EmotionRegistry>
      </body>
    </html>
  );
}
