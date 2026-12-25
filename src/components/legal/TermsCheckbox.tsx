import type { LegalTerms } from "@/types";
import { Checkbox } from "@/components/ui/Checkbox";
import { TermsLinks } from "./TermsLinks";

export function TermsCheckbox({
  terms,
  checked,
  onChange,
}: {
  terms: LegalTerms | null | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (!terms) return null;
  return (
    <div data-testid="accept-terms">
      <Checkbox
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        required
        label={
          <>
            I accept <TermsLinks terms={terms} />.
          </>
        }
      />
    </div>
  );
}
