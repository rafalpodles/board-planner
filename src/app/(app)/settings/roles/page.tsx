"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { CustomRoles } from "@/components/settings/CustomRoles";

export default function RolesSettingsPage() {
  const router = useRouter();
  const { isAdmin, isLoading } = useAuth();

  useEffect(() => {
    if (!isLoading && !isAdmin) router.replace("/projects");
  }, [isAdmin, isLoading, router]);

  if (isLoading || !isAdmin) return null;

  return <CustomRoles />;
}
