// src/schema.ts

export const DOMAINS = [
    "Video", "Image", "Audio", "Text", "Code", "Browser", "Robotics", "3D",
    "Data", "Training", "Models", "Infrastructure", "Multimodal",
    "Security", "Productivity", "Finance", "Science", "Gaming", "Other",
] as const

export type Domain = typeof DOMAINS[number]

export const SUBDOMAINS_BY_DOMAIN: Record<Domain, readonly string[]> = {
    Video: ["Editor", "Generation", "Motion Capture", "Streaming", "Analysis", "VFX", "Game Engine", "Avatar/Talking Head", "Other"],
    Image: ["Generation", "Editing", "Restoration", "Segmentation", "Style Transfer", "Diffusion Tools", "Other"],
    Audio: ["Speech", "Music", "Voice Cloning", "Source Separation", "Effects", "Transcription", "Other"],
    Text: ["LLM Core", "RAG", "Translation", "Summarization", "Search", "Embeddings", "NLP Tools", "Prompt Engineering", "Other"],
    Code: ["Generation", "Review", "Completion", "Refactoring", "IDE Plugin", "CLI Coding Agent", "Coding Agent Framework", "Documentation", "Testing", "Debugging", "Other"],
    Browser: ["Automation", "Scraping", "Extension", "Web Agent", "Anti-detect", "Other"],
    Robotics: ["VLA Models", "Simulation", "Control", "Manipulation", "Locomotion", "Other"],
    "3D": ["Mesh Generation", "NeRF/Gaussian Splatting", "Scene Understanding", "Modeling Tools", "Rendering", "Other"],
    Data: ["ETL/Pipelines", "Synthetic Data", "Annotation", "Quality/Validation", "Web Crawling", "Other"],
    Training: ["Fine-tuning", "RL/RLHF", "Distributed Training", "Distillation", "Quantization", "Pretraining", "Other"],
    Models: ["LLM Weights", "Vision Models", "Audio Models", "Multimodal Models", "Specialized Models", "Other"],
    Infrastructure: ["Inference Server", "GPU/Hardware", "Vector DB", "Model Routing", "Observability", "Cost Optimization", "Other"],
    Multimodal: ["VLM", "World Models", "Document Understanding", "Multimodal Generation", "Other"],
    Security: ["Red Team", "Blue Team", "AI Safety/Jailbreaks", "Bug Bounty", "Forensics", "Privacy", "Other"],
    Productivity: ["Notes", "Tasks", "Email/Calendar", "Writing", "Personal Assistant", "Files", "Communication", "Other"],
    Finance: ["Algorithmic Trading", "Quant Research", "DeFi", "Analysis/Reporting", "Other"],
    Science: ["Computational Biology", "Drug Discovery", "Physics", "Chemistry", "Math", "Research Tools", "Other"],
    Gaming: ["Game AI", "Procedural Generation", "Game Engines", "Modding", "Other"],
    Other: ["Other"],
}

export const REPO_TYPES = [
    "Application", "Library", "Framework", "CLI Tool",
    "AI Agent", "Agent Framework", "MCP Server", "Plugin/Extension",
    "Skill Pack", "Awesome List", "Tutorial/Course", "Paper Code",
    "Dataset", "Model Weights", "Self-hosted Service", "Boilerplate/Template",
] as const

export type RepoType = typeof REPO_TYPES[number]

export const PLATFORMS = [
    "Web", "CLI", "macOS", "Windows", "Linux",
    "iOS", "Android", "Browser Extension", "Server-only",
] as const

export type Platform = typeof PLATFORMS[number]

export const TARGETS = [
    "Claude Code", "Claude.ai", "Codex CLI", "Cursor", "GitHub Copilot",
    "Gemini CLI", "ChatGPT", "Anthropic API", "OpenAI API", "Generic LLM",
] as const

export type Target = typeof TARGETS[number]

export function formatSubdomainsForPrompt(): string {
    return JSON.stringify(SUBDOMAINS_BY_DOMAIN, null, 2)
}
