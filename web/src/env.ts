import { z } from "zod";

const EnvSchema = z.object({
  VITE_RPC_URL: z.string().url(),
  VITE_NETWORK_PASSPHRASE: z.string().min(10),
  VITE_CONTRACT_ID: z.string().regex(/^C[A-Z2-7]{55}$/, "Must be a valid Soroban C... contract ID"),
  VITE_DEMO_VAULT_ID: z.string().regex(/^C[A-Z2-7]{55}$/, "Must be a valid Soroban C... contract ID"),
  VITE_SIM_SOURCE: z.string().regex(/^G[A-Z2-7]{55}$/, "Must be a valid Stellar G... public key"),
  VITE_IRIS_API_URL: z.string().url(),
  VITE_REFLECTOR_FX_ID: z.string().regex(/^C[A-Z2-7]{55}$/, "Must be a valid Soroban C... contract ID"),
  VITE_REFLECTOR_EXT_ID: z.string().regex(/^C[A-Z2-7]{55}$/, "Must be a valid Soroban C... contract ID"),
  VITE_DEMO_SECONDARY_RECIPIENT: z.string().regex(/^G[A-Z2-7]{55}$/, "Must be a valid Stellar G... public key"),
  VITE_SMART_ACCOUNT_WASM_HASH: z.string().regex(/^[a-fA-F0-9]{64}$/, "Must be a 64-char hex WASM hash"),
  VITE_DEFAULT_EVM_RECIPIENT: z.string().regex(/^0x[a-fA-F0-9]{40}$/, "Must be a valid 0x EVM address"),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function loadEnv(): AppEnv {
  return EnvSchema.parse({
    VITE_RPC_URL: import.meta.env.VITE_RPC_URL,
    VITE_NETWORK_PASSPHRASE: import.meta.env.VITE_NETWORK_PASSPHRASE,
    VITE_CONTRACT_ID: import.meta.env.VITE_CONTRACT_ID,
    VITE_DEMO_VAULT_ID: import.meta.env.VITE_DEMO_VAULT_ID,
    VITE_SIM_SOURCE: import.meta.env.VITE_SIM_SOURCE,
    VITE_IRIS_API_URL: import.meta.env.VITE_IRIS_API_URL,
    VITE_REFLECTOR_FX_ID: import.meta.env.VITE_REFLECTOR_FX_ID,
    VITE_REFLECTOR_EXT_ID: import.meta.env.VITE_REFLECTOR_EXT_ID,
    VITE_DEMO_SECONDARY_RECIPIENT: import.meta.env.VITE_DEMO_SECONDARY_RECIPIENT,
    VITE_SMART_ACCOUNT_WASM_HASH: import.meta.env.VITE_SMART_ACCOUNT_WASM_HASH,
    VITE_DEFAULT_EVM_RECIPIENT: import.meta.env.VITE_DEFAULT_EVM_RECIPIENT,
  });
}
