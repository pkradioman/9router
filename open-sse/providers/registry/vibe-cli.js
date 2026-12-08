export default {
  id: "vibe-cli",
  alias: "vibe",
  aliases: ["vibe-cli"],
  uiAlias: "vibe",
  display: {
    name: "Mistral Vibe (plan)",
    icon: "auto_awesome",
    color: "#FA520F",
    textIcon: "VB",
    website: "https://chat.mistral.ai",
    notice: {
      signupUrl: "https://chat.mistral.ai/code/extensions",
      text: "Runs the local `vibe` CLI login through ACP (`uv tool install mistral-vibe`, then log in once). Billed against the Vibe plan, not API credit. Client tool calls pass through; Vibe's own shell runs its allowlisted commands (ls, etc.) without asking, and everything else is denied by the ask-mode policy.",
    },
  },
  category: "free",
  authType: "none",
  noAuth: true,
  authModes: ["none"],
  transport: {
    baseUrl: "vibe://acp/stdio",
    format: "openai",
  },
  models: [
    { id: "mistral-large-4-0", name: "Mistral Large 4.0" },
    { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash" },
    { id: "zai-glm-5-3", name: "GLM 5.3" },
    { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash" },
  ],
};
