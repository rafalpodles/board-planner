import { GET as get } from "@/lib/task-picture-route";
import { throughCatchAll } from "@/lib/through-catch-all";

export const GET = throughCatchAll(["projectId", "taskId", "fileId"], get);
