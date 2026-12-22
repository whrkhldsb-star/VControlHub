import { watchHistorySteps } from "@/lib/browser-history";

// Before the router adds its own listener, which would answer every step.
watchHistorySteps();
