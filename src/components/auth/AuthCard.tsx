import Image from "next/image";
import { Card } from "@/components/ui/Card";

export const authPrimaryLinkClass =
  "focus-ring flex min-h-[48px] w-full items-center justify-center rounded-control bg-primary-solid px-6 py-3 text-center font-medium text-on-solid transition-colors hover:bg-primary-solid-hover";

export const authSecondaryLinkClass = "focus-ring text-text-muted underline hover:text-text";

interface AuthCardProps {
  title: React.ReactNode;
  lead?: React.ReactNode;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  role?: "status";
  testId?: string;
}

export function AuthCard({ title, lead, children, footer, role, testId }: AuthCardProps) {
  return (
    <main data-auth-card className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-[400px]" data-testid={testId}>
        <Image src="/logo.svg" alt="" width={40} height={40} className="mx-auto mb-6" priority />
        <Card className="rounded-container p-8">
          <div role={role}>
            <h1 className="text-center text-title-xl text-text">{title}</h1>
            {typeof lead === "string" ? (
              <p className="mt-2 text-center text-body text-text-muted">{lead}</p>
            ) : (
              lead && <div className="mt-2 text-center text-body text-text-muted">{lead}</div>
            )}
            {children && <div className="mt-6">{children}</div>}
          </div>
        </Card>
        {footer && <div className="mt-4 text-center text-meta text-text-muted">{footer}</div>}
      </div>
    </main>
  );
}
