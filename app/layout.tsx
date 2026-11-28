import { Inter } from "next/font/google";
import "../styles/globals.scss";
import { Toaster } from "react-hot-toast";
import { ThemeProvider } from "next-themes";
import ClientProvider from "@/redux/ClientProvider";

const inter = Inter({ subsets: ["latin"] });

export const metadata = {
  title: "TaskFlow",
  description: "Organising WorkFlow",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={inter.className}>
        {/* ThemeProvider owns the pre-hydration theme script, so it must be
            outside the Redux gate. Keeping it inside sent no script in the
            server HTML and every dark-mode visit flashed light. */}
        <ThemeProvider attribute="class">
          <ClientProvider>{children}</ClientProvider>
          <Toaster position="top-right" />
        </ThemeProvider>
      </body>
    </html>
  );
}
