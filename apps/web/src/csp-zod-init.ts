import { z } from "zod";

// Disable Zod v4 JIT (`new Function`) before any schema module constructs a `$ZodObject`,
// preventing `script-src` `eval` `securitypolicyviolation` reports under strict CSP (SEC-09).
z.config({ jitless: true });
