// src/awesome/content.ts
// Single source of all authored prose. Edited by humans / the copy workflow phase.
// Keys are driven by schema.ts; the bijection test in awesome-content.test.ts enforces coverage.
// The {repoCount} token in SITE copy is replaced with the live total at build time.
import { type Domain, type RepoType } from "../schema.ts"

export interface CategoryCopy { emoji: string; blurb: string }
export interface PageIntro { title?: string; intro: string }

export const SITE: { title: string; tagline: string; pitch: string; footer: string } = {
    title: "Awesome AI Repos",
    tagline: "{repoCount} AI and agent repos, auto-distilled from what's actually being shared on X — ranked, classified, and worth your stars.",
    pitch: "The frontier moves daily, and the best new AI tooling rarely lands on a press release — it drops in a tweet. This catalog watches X for the repos developers are genuinely shipping and sharing, then filters to the ones with traction (10+ stars) and sorts the signal from the hype.\n\nEvery repo is auto-classified into a real taxonomy: **19 domains** from Video, Audio, and Code to Robotics, Security, Finance, and Science — sliced further into focused subdomains like *CLI Coding Agent*, *RAG*, *Voice Cloning*, *Gaussian Splatting*, and *Inference Server*. Each entry is also tagged by **type** — agent framework, MCP server, library, model weights, skill pack, paper code, and more — so you can jump straight to the shape of thing you need.\n\nNo endless scrolling, no SEO sludge. Whether you're hunting an agent framework, a self-hostable inference stack, the latest diffusion tooling, or just want to see what's heating up this week, you'll find it here faster than anywhere else.\n\nBookmark it. The frontier won't wait, and neither does this list.",
    footer: "Explore the full, sortable catalog at **[gh-ai.leap-forward.ca](https://gh-ai.leap-forward.ca/)** — filter by domain, language, or star count and dig into anything that catches your eye. This list is auto-generated and continuously refreshed as new repos surface on X, so check back often. Found something great? Go give it a star. 🛰️",
}

export const DOMAIN_COPY: Record<Domain, CategoryCopy> = {
    Video: {
        emoji: "🎬",
        blurb: "Generate cinematic clips from a text prompt, retime footage, or capture motion with nothing but a webcam. This is where AI stops describing the world and starts directing it, frame by frame.",
    },
    Image: {
        emoji: "🖼️",
        blurb: "From a blank canvas to a billion pixels of detail, these tools paint, repair, and reimagine. Whether you're prompting a masterpiece or rescuing a blurry scan, the state of the art lives here.",
    },
    Audio: {
        emoji: "🎧",
        blurb: "Clone a voice from a few seconds, score a track from a hum, or pull vocals clean out of a finished mix. Sound has become fully programmable, and these repos hold the keys.",
    },
    Text: {
        emoji: "📝",
        blurb: "The beating heart of the AI boom: the models that reason, the retrieval that grounds them, and the tooling that ships them to production. If you build with language, you'll find your stack here.",
    },
    Code: {
        emoji: "💻",
        blurb: "This is where AI stops suggesting and starts shipping. From models that write entire features to agents that open PRs while you sleep, these repos are rewriting how software gets built.",
    },
    Browser: {
        emoji: "🌐",
        blurb: "The browser is the new API surface, and these repos teach machines to drive it. Point an agent at any website and watch it click, scrape, and fill forms like a human who never gets tired.",
    },
    Robotics: {
        emoji: "🤖",
        blurb: "AI is escaping the screen and grabbing things in the real world. These repos power robots that see, plan, and move, from vision-language-action models to the simulators where they learn before touching hardware.",
    },
    "3D": {
        emoji: "🧊",
        blurb: "Text in, geometry out. These repos turn prompts and photos into meshes, splats, and full scenes, collapsing the gap between an idea and a renderable 3D world.",
    },
    Data: {
        emoji: "🗂️",
        blurb: "Models are only as good as what you feed them, and this is where the feedstock gets made. From pipelines that move terabytes to synthetic generators and annotation toolkits, here's everything for turning raw chaos into training-grade fuel.",
    },
    Training: {
        emoji: "🏋️",
        blurb: "This is where raw weights become something brilliant. Whether you're fine-tuning a 7B on one GPU or pretraining across a cluster, you'll find the recipes, frameworks, and tricks that turn compute into capability.",
    },
    Models: {
        emoji: "🧠",
        blurb: "The crown jewels: open weights you can download, run, and build on today. Browse the frontier of LLMs, vision, audio, and multimodal systems that rival the closed labs.",
    },
    Infrastructure: {
        emoji: "⚙️",
        blurb: "The unglamorous layer that decides whether your AI ships or stalls. Serve models fast, store embeddings, route traffic, watch costs, and keep the whole stack observable in production.",
    },
    Multimodal: {
        emoji: "👁️",
        blurb: "Where models stop reading and start seeing, hearing, and reasoning across pixels, text, and video at once. This is the frontier where AI perceives the world the way you do, and the repos here let you build it.",
    },
    Security: {
        emoji: "🛡️",
        blurb: "AI is now both the weapon and the shield, and this is where that arms race plays out in code. Find offensive agents that probe for holes, defensive tooling that catches them, and the safety research keeping models honest.",
    },
    Productivity: {
        emoji: "⚡",
        blurb: "The everyday-tool layer where AI quietly hands you back hours. These repos plug into your notes, inbox, and task list to draft, sort, and remember so you don't have to.",
    },
    Finance: {
        emoji: "💸",
        blurb: "Where AI meets money on the line. From bots that trade while you sleep to models that crunch alpha out of noise, these repos turn market data into edge — and the stakes make every line of code count.",
    },
    Science: {
        emoji: "🔬",
        blurb: "AI is rewriting the pace of discovery — folding proteins in hours, simulating particles, and proving theorems. These repos put research-grade models in your hands, the same tooling pushing the frontier in labs worldwide.",
    },
    Gaming: {
        emoji: "🎮",
        blurb: "Games are AI's favorite proving ground — and now the agents that learned to play are building the worlds too. Spawn smarter NPCs, generate infinite levels, and bolt intelligence straight into your engine.",
    },
    Other: {
        emoji: "🧩",
        blurb: "The wildcards — sharp, useful AI repos that defy tidy categories. Browse here for the unexpected tools and experiments that don't fit a box but absolutely earn a star.",
    },
}

export const SUBDOMAIN_COPY: Record<Domain, Record<string, string>> = {
    Video: {
        Editor: "AI-driven cutting, trimming, and timeline magic that turns raw footage into a finished edit",
        Generation: "Text-to-video and image-to-video models that conjure full clips from a single prompt",
        "Motion Capture": "Turn ordinary video into rigged 3D motion, no suit or studio required",
        Streaming: "Real-time inference for live video: filters, overlays, and analysis at broadcast speed",
        Analysis: "Detect, track, and caption everything happening across thousands of frames",
        VFX: "Rotoscoping, compositing, and effects that used to take a render farm and a week",
        "Game Engine": "Neural rendering and generative worlds that build playable scenes on the fly",
        "Avatar/Talking Head": "Lip-synced, photoreal presenters driven by audio or a single portrait",
        Other: "Frame interpolation, super-resolution, and the clever odd tools that quietly upgrade any pipeline",
    },
    Image: {
        Generation: "Prompt-to-picture models that render photoreal, painterly, or impossible images in seconds",
        Editing: "Inpaint, outpaint, and instruction-edit pixels with a sentence instead of a brush",
        Restoration: "Denoise, deblur, and revive old or damaged photos to crisp clarity",
        Segmentation: "Pixel-perfect masks and cutouts that isolate any object on command",
        "Style Transfer": "Repaint any photo in the look of any artist, era, or aesthetic",
        "Diffusion Tools": "ControlNets, LoRAs, samplers, and the toolkit that tames diffusion models",
        Other: "Captioners, upscalers, and dataset wranglers worth keeping in your back pocket",
    },
    Audio: {
        Speech: "Natural text-to-speech and speech synthesis that sound human, not robotic",
        Music: "Generate melodies, beats, and full arrangements from text or a few seed notes",
        "Voice Cloning": "Capture a voice from seconds of audio and make it say anything",
        "Source Separation": "Split any mix into clean vocal, drum, and instrument stems",
        Effects: "Neural reverb, denoising, and mastering that polish audio in real time",
        Transcription: "Fast, accurate speech-to-text with diarization across dozens of languages",
        Other: "Sound event detection, audio fingerprinting, and niche tools the pros reach for",
    },
    Text: {
        "LLM Core": "Foundation models, training frameworks, and inference engines that power everything else",
        RAG: "Retrieval pipelines that feed LLMs real, sourced facts instead of guesses",
        Translation: "Neural machine translation that bridges languages with near-native fluency",
        Summarization: "Compress documents, threads, and transcripts into the parts that matter",
        Search: "Semantic and hybrid search that understands intent, not just keywords",
        Embeddings: "Vector models and stores that turn meaning into math for retrieval and clustering",
        "NLP Tools": "Tokenizers, NER, parsing, and the classic building blocks of language pipelines",
        "Prompt Engineering": "Frameworks for crafting, testing, and optimizing prompts that actually behave",
        Other: "Evals, guardrails, and experimental text tooling worth a closer look",
    },
    Code: {
        Generation: "Turn a prompt into working functions, files, and whole apps in one shot",
        Review: "AI reviewers that catch bugs, smells, and security holes before a human ever opens the diff",
        Completion: "Next-token autocomplete that reads your whole repo and finishes the thought as you type",
        Refactoring: "Untangle legacy spaghetti, modernize APIs, and migrate codebases without breaking the build",
        "IDE Plugin": "Drop the model straight into VS Code, JetBrains, and Vim where you already live",
        "CLI Coding Agent": "Terminal-native agents that plan, edit files, run tests, and ship from the command line",
        "Coding Agent Framework": "Build your own autonomous dev with tool use, memory, and multi-step planning baked in",
        Documentation: "Generate docstrings, READMEs, and API references that actually stay in sync with the code",
        Testing: "Auto-write unit tests, fuzz edge cases, and chase down coverage gaps you'd never spot",
        Debugging: "Paste the stack trace and let the model find the root cause and the fix",
        Other: "Commit-message writers, code search, and dev-loop oddballs worth a star",
    },
    Browser: {
        Automation: "Script clicks, navigation, and form-filling that run unattended at scale",
        Scraping: "Pull structured data from messy pages with LLMs that survive layout changes",
        Extension: "AI superpowers injected straight into Chrome and Firefox tabs",
        "Web Agent": "Give it a goal, it figures out the clicks across multiple sites on its own",
        "Anti-detect": "Stealth fingerprints and proxies that keep bots from getting flagged",
        Other: "Session recorders, captcha helpers, and headless browser glue",
    },
    Robotics: {
        "VLA Models": "Vision-language-action models that map what a robot sees and hears straight to motor commands",
        Simulation: "Train policies in fast physics sandboxes before risking real hardware",
        Control: "Closed-loop policies that turn high-level intent into precise joint motion",
        Manipulation: "Grasp, place, and assemble with dexterous hands and arms that learn from demos",
        Locomotion: "Teach legged and wheeled robots to walk, run, and recover on rough terrain",
        Other: "Teleop rigs, datasets, and hardware drivers that round out the stack",
    },
    "3D": {
        "Mesh Generation": "Spin up textured, game-ready 3D models from a text prompt or single image",
        "NeRF/Gaussian Splatting": "Reconstruct photoreal scenes from a handful of photos and fly the camera anywhere",
        "Scene Understanding": "Segment, label, and reason about 3D space from point clouds and depth",
        "Modeling Tools": "AI copilots wired into Blender and the rest of your 3D pipeline",
        Rendering: "Neural and differentiable renderers that turn geometry into pixels fast",
        Other: "Avatars, 4D motion, and point-cloud utilities worth a look",
    },
    Data: {
        "ETL/Pipelines": "Move, transform, and orchestrate data at scale so your models never starve mid-train",
        "Synthetic Data": "Generate training data out of thin air when the real thing is scarce, private, or expensive",
        Annotation: "Label faster with human-in-the-loop tooling, active learning, and LLM-assisted tagging",
        "Quality/Validation": "Catch leaks, dupes, and garbage rows before they poison your dataset",
        "Web Crawling": "Scrape, harvest, and clean the open web into structured, model-ready corpora",
        Other: "Dataset versioning, dedup, and the odds-and-ends that keep your data stack honest",
    },
    Training: {
        "Fine-tuning": "Adapt foundation models to your task with LoRA, PEFT, and full-parameter tuning",
        "RL/RLHF": "Align models to human preferences with PPO, DPO, and reward modeling that actually converges",
        "Distributed Training": "Shard, parallelize, and scale across hundreds of GPUs without melting your budget",
        Distillation: "Compress a giant teacher into a tiny student that punches way above its size",
        Quantization: "Squeeze models to 4-bit and below while keeping the accuracy that matters",
        Pretraining: "Build foundation models from scratch with battle-tested training stacks",
        Other: "Curriculum tricks, optimizers, and experimental training methods worth a look",
    },
    Models: {
        "LLM Weights": "Open large language models you can grab, run, and fine-tune without an API bill",
        "Vision Models": "State-of-the-art image understanding, detection, and segmentation backbones",
        "Audio Models": "Speech recognition, TTS, and music generation that sound shockingly real",
        "Multimodal Models": "Models that see, read, and listen at once, fusing text, image, and audio",
        "Specialized Models": "Domain experts for code, biology, math, and other narrow but mighty tasks",
        Other: "Niche checkpoints, merges, and experimental weights worth a download",
    },
    Infrastructure: {
        "Inference Server": "Serve models with blazing throughput and low latency under real traffic",
        "GPU/Hardware": "Squeeze every FLOP from your accelerators with kernels, drivers, and scheduling",
        "Vector DB": "Store and search billions of embeddings in milliseconds for RAG and semantic search",
        "Model Routing": "Send each request to the right model or provider for the best speed-cost-quality mix",
        Observability: "Trace, log, and debug LLM apps so silent failures stop hiding in production",
        "Cost Optimization": "Slash your token and GPU bill with caching, batching, and smart spend controls",
        Other: "Gateways, load balancers, and infra glue that keep the lights on",
    },
    Multimodal: {
        VLM: "Vision-language models that look at an image and tell you what's really going on",
        "World Models": "Systems that learn the physics and dynamics of an environment, then dream the next frame",
        "Document Understanding": "Turn scanned PDFs, tables, and messy invoices into structured data agents can actually use",
        "Multimodal Generation": "Type a prompt, get images, audio, and video back from a single unified model",
        Other: "Cross-modal odds and ends: audio-visual fusion, embodied perception, and experiments that don't fit a box yet",
    },
    Security: {
        "Red Team": "Autonomous attackers that hunt vulnerabilities and exploit them before the bad guys do",
        "Blue Team": "AI-powered defense, detection, and incident response that never sleeps",
        "AI Safety/Jailbreaks": "Break the guardrails, then learn how to build ones that actually hold",
        "Bug Bounty": "Agents that triage, reproduce, and write up vulns to chase real payouts",
        Forensics: "Reconstruct the attack: log analysis, malware teardown, and evidence at machine speed",
        Privacy: "PII redaction, differential privacy, and keeping your data out of the training set",
        Other: "Supply-chain scanners, threat-intel feeds, and the niche security tooling worth bookmarking",
    },
    Productivity: {
        Notes: "Second-brain tools that capture, link, and resurface your ideas on demand",
        Tasks: "To-do managers that prioritize, break down, and chase your work for you",
        "Email/Calendar": "Inbox triage and scheduling agents that clear the noise and book the meeting",
        Writing: "Drafting, editing, and rewriting copilots that match your voice and tighten your prose",
        "Personal Assistant": "All-in-one agents that plan your day, run errands, and answer before you ask",
        Files: "Auto-organizing, search, and Q&A over the document graveyard on your hard drive",
        Communication: "Meeting note-takers, chat summarizers, and reply drafters that keep teams in sync",
        Other: "Habit trackers, clipboard managers, and the small workflow hacks that add up fast",
    },
    Finance: {
        "Algorithmic Trading": "Strategy engines, backtesters, and live execution bots that turn signals into fills",
        "Quant Research": "Factor models, signal mining, and statistical toolkits for hunting alpha in the noise",
        DeFi: "On-chain agents, MEV bots, and smart-contract analyzers working the decentralized markets",
        "Analysis/Reporting": "LLM pipelines that read filings, earnings calls, and dashboards so you don't have to",
        Other: "Risk engines, portfolio optimizers, and fintech odd-ones worth a second look",
    },
    Science: {
        "Computational Biology": "Genomics pipelines, protein structure predictors, and sequence models decoding life itself",
        "Drug Discovery": "Molecular generators and binding predictors compressing years of wet-lab work into compute",
        Physics: "Neural simulators and surrogate models for dynamics that classical solvers choke on",
        Chemistry: "Reaction predictors, retrosynthesis planners, and models that dream up new molecules",
        Math: "Theorem provers, symbolic solvers, and reasoning engines tackling formal proofs",
        "Research Tools": "Paper search, literature synthesis, and experiment trackers built for serious science",
        Other: "Climate models, materials science, and cross-disciplinary gems too good to skip",
    },
    Gaming: {
        "Game AI": "Reinforcement-learning agents and behavior systems that make NPCs actually think",
        "Procedural Generation": "Generators that conjure endless levels, maps, and assets from a single seed",
        "Game Engines": "AI-native engines and frameworks for building intelligent gameplay from the ground up",
        Modding: "Tools that inject AI behavior, dialogue, and content into the games you already love",
        Other: "Simulation sandboxes, bot frameworks, and playful experiments worth a look",
    },
    Other: {
        Other: "Genre-bending projects and one-of-a-kind tools that are too good to leave uncatalogued",
    },
}

export const TYPE_COPY: Record<RepoType, CategoryCopy> = {
    Application: {
        emoji: "🚀",
        blurb: "Full-blown products you can run today, not weekend experiments. From AI-native editors to chat interfaces, these are finished tools shipping real features to real users.",
    },
    Library: {
        emoji: "📦",
        blurb: "Drop-in building blocks that do the hard part so you don't have to. Import one, save a week, and get back to shipping your actual product.",
    },
    Framework: {
        emoji: "🏗️",
        blurb: "Opinionated foundations that shape how you build entire AI systems. Adopt one and inherit batteries-included structure, conventions, and an ecosystem instead of wiring everything from scratch.",
    },
    "CLI Tool": {
        emoji: "⌨️",
        blurb: "Terminal-first power that fits into pipes, scripts, and CI without a browser tab in sight. Fast, scriptable, and right where developers already live.",
    },
    "AI Agent": {
        emoji: "🤖",
        blurb: "Autonomous workers that plan, call tools, and chase a goal across many steps. Hand off the task and watch it reason its way to done.",
    },
    "Agent Framework": {
        emoji: "🧩",
        blurb: "The scaffolding for building your own agents: memory, tool calling, planning loops, and multi-agent orchestration. Bring the goal, skip the plumbing.",
    },
    "MCP Server": {
        emoji: "🔌",
        blurb: "Plug new powers straight into Claude, Cursor, and any MCP-aware client. Each one exposes tools, data, or APIs your assistant can call on the spot.",
    },
    "Plugin/Extension": {
        emoji: "🧷",
        blurb: "Bolt AI onto the tools you already use, from VS Code to your browser. Install, restart, and suddenly your favorite app got a lot smarter.",
    },
    "Skill Pack": {
        emoji: "🎒",
        blurb: "Bundled know-how that teaches an agent a new trick on demand. Drop one in to give your assistant instant domain expertise without retraining.",
    },
    "Awesome List": {
        emoji: "🗂️",
        blurb: "Hand-picked maps to a whole subfield, saving you hours of search-engine archaeology. Start here, then follow the best links outward.",
    },
    "Tutorial/Course": {
        emoji: "🎓",
        blurb: "Learn by building, with code you can run as you read. These walk you from blank editor to working system, no hand-waving.",
    },
    "Paper Code": {
        emoji: "🔬",
        blurb: "The official implementations behind the research everyone's citing. Reproduce the results, then bend the technique to your own problem.",
    },
    Dataset: {
        emoji: "📊",
        blurb: "Ready-to-train data that would've cost you months to collect and clean. Point your pipeline at it and start learning today.",
    },
    "Model Weights": {
        emoji: "🧠",
        blurb: "Pretrained brains you can download, run locally, and fine-tune on your own terms. Skip the GPU bill and start from state of the art.",
    },
    "Self-hosted Service": {
        emoji: "🖥️",
        blurb: "Run it on your own hardware and keep your data in your own walls. Deploy with Docker, own the stack, and ditch the per-token bill.",
    },
    "Boilerplate/Template": {
        emoji: "⚡",
        blurb: "A wired-up starting line so you skip the boring setup and ship on day one. Clone, rename, and you're already past the blank-page problem.",
    },
}

export const PAGE_COPY: Record<"byLanguage" | "byTarget" | "topStarred" | "resourceLists", PageIntro> = {
    byLanguage: {
        intro: "🧬 Pick your stack and dive straight in: from Python's deep-learning juggernauts to Rust's blazing inference engines, TypeScript agent frameworks, and Go infra tooling. Every repo sorted by the language you actually write, so you can clone something that fits your toolchain today.",
    },
    byTarget: {
        intro: "🎯 Built for the AI tools you already live in: Claude Code, Cursor, Codex CLI, MCP servers, and more. Skill packs, extensions, and integrations grouped by the agent or runtime they plug into, so you can supercharge your exact setup. Coverage is partial, showing only repos tagged to a specific target.",
    },
    topStarred: {
        intro: "⭐ The heavy hitters: the 200 most-starred projects across the entire catalog, ranked by the only metric the community votes with. If you have time for just one page, this is the one, the battle-tested frameworks and breakout tools everyone is already building on.",
    },
    resourceLists: {
        intro: "🗺️ The maps that lead to every other treasure: hand-picked awesome-lists, curated collections, and meta-resources that bundle hundreds of tools into one link. Start here when you want the lay of the land before going deep.",
    },
}
