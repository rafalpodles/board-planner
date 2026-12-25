"use client";

import { useState } from "react";
import Image from "next/image";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Select";
import { useTheme } from "@/components/ThemeProvider";
import { NotFoundExperience, type MissingKind } from "./NotFoundExperience";
import styles from "./proposals.module.css";

export function NotFoundProposals() {
  const [kind, setKind] = useState<MissingKind>("page");
  const { theme, setPreference } = useTheme();

  return (
    <div className={styles.preview}>
      <header className={styles.toolbar}>
        <div className={styles.title}><span>BP–262</span><h1>Mały błąd. Dobry powrót.</h1></div>
        <Button type="button" variant="secondary" size="sm" className="shrink-0 gap-2" onClick={() => setPreference(theme === "dark" ? "light" : "dark")}>
          {theme === "dark" ? <Sun aria-hidden className="h-4 w-4" /> : <Moon aria-hidden className="h-4 w-4" />}
          {theme === "dark" ? "Jasny motyw" : "Ciemny motyw"}
        </Button>
      </header>
      <div className={styles.context}>
        <p>Wybrany wariant: Zagubiona karta.</p>
        <Select
          label="Scenariusz"
          size="sm"
          wrapperClassName="w-64 max-w-full"
          value={kind}
          onChange={(event) => setKind(event.target.value as MissingKind)}
          options={[
            { value: "page", label: "Strona / zasób niedostępny" },
            { value: "organisation", label: "Nieznana organizacja" },
            { value: "suspended", label: "Organizacja zawieszona" },
          ]}
        />
      </div>
      <div className={styles.app}>
        {kind === "page" && <aside className={styles.sidebar}>
          <div className={styles.logo}><Image src="/logo.svg" alt="" width={25} height={25} />Board Planner</div>
          <div className={styles.search}>⌕ <span>Search anything</span><kbd>⌘ K</kbd></div>
          <div className={styles.navigation}><span>▦ <strong>Projects</strong></span><span>✓ <strong>My tasks</strong></span><span>▧ <strong>Notifications</strong></span></div>
          <p className={styles.projectLabel}>YOUR PROJECTS</p>
          <span className={styles.project}>▱ <span>Board Planner</span><small>BP</small></span>
          <span className={styles.project}>▱ <span>Website</span><small>WEB</small></span>
          <div className={styles.account}><span>RP</span><div>Rafal<small>Personal workspace</small></div><span>⌄</span></div>
        </aside>}
        <div className={styles.canvas}>
          <div className={styles.address}><span>{kind === "page" ? "Projects / Page not found" : "Board Planner / Organisation"}</span><span>· · ·</span></div>
          <NotFoundExperience kind={kind} standalone={kind !== "page"} signIn="https://login.board-planner.com" />
        </div>
      </div>
      <p className={styles.footer}>Zagubiona karta · jeden spokojny komunikat dla brakującego zasobu i braku dostępu · ten sam motyw co aplikacja</p>
    </div>
  );
}
