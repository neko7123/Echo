// Vercel's Express entry point. Exporting the app here lets Vercel route every
// nested API path (/api/chatbots/:id/chat, /api/presentation, TTS, etc.) to the
// same Express application.
export { default } from "./server.mjs";
