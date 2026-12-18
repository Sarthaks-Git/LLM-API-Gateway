// The gateway's OWN API key for each upstream provider (Gemini, Groq).
// Stored ENCRYPTED (AES-256-GCM). A database dump alone doesn't reveal it;
// you'd also need ENCRYPTION_KEY, which lives only in the server's environment.
import mongoose from 'mongoose';

export const KEYED_PROVIDERS = ['gemini', 'groq'];

const providerCredentialSchema = new mongoose.Schema(
  {
    provider: { type: String, enum: KEYED_PROVIDERS, required: true, unique: true },
    ciphertext: { type: String, required: true }, // "v1:iv:tag:data"
    last4: { type: String, required: true }, // display only, e.g. "…a1B2"
  },
  { timestamps: true },
);

export const ProviderCredential = mongoose.model('ProviderCredential', providerCredentialSchema);
