import Link from "next/link";
import { AuthCard, authSecondaryLinkClass } from "@/components/auth/AuthCard";

/** What the password pages say on an instance that has turned password sign-in off. */
export function PasswordSignInOff() {
  return (
    <AuthCard
      title="Passwords are not used here"
      lead="Sign-in here uses a provider only, so there is no password to reset."
    >
      <p className="text-center text-body">
        <Link href="/login" className={authSecondaryLinkClass}>
          Go to sign in
        </Link>
      </p>
    </AuthCard>
  );
}
