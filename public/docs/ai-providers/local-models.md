# Local models

Ternlux can run AI models on your own computer with no other software. It
ships with llama.cpp's `llama-server` and runs GGUF models itself, so you
don't need Ollama, LM Studio, an account or an API key, and nothing is sent
to a cloud service.

Ollama and LM Studio still work as [providers](providers.md) if you already
run one; the built-in runtime is simply the zero-setup route.

## Choosing a model

Open **Settings → AI Provider → Local Models**, or choose *On this
computer* when you first launch Ternlux.

- **Chat model**: answers questions, builds workflows and writes SQL.
- **Embedding model**: turns text into vectors for semantic search and
  vector steps.

Each role has a short **Recommended** list of small, permissively licensed
models that run well on a laptop, plus what's **Popular on Hugging Face**.
Each entry shows its download size and whether it fits this computer's
memory. The exact file (a 4-bit quantization for chat models, higher
precision for embeddings) and its checksum come live from Hugging Face.
Downloading a model needs an internet connection once; after that it runs
offline.

## How it runs

- A small proxy on `127.0.0.1` speaks the same OpenAI-compatible API every
  other provider uses, so the assistant, workflows and skills treat a local
  model like any other.
- Nothing runs until a local model is used. The first request starts a
  `llama-server` for that role (chat or embedding); it stops after about
  10 minutes without requests, and when Ternlux quits.
- One model per role is loaded at a time. Asking for a different model of
  the same role swaps it once in-flight requests finish.
- The chat model runs with a **16,384-token context window**. The
  assistant's instructions and tool list take roughly half of it before
  any data comes back, so long tool results (a list of many connections,
  wide query results) fill it quickly. Start a new chat for each
  question, and name the connection or tables you mean. When a request
  doesn't fit, the assistant stops with an error saying it exceeds the
  available context size.

## What to expect

Small local models are good at exploring data, writing straightforward SQL
and following clear instructions. Long multi-step analysis needs a larger
model and more memory, or a cloud provider. Everything else about the
assistant is the same: queries stay read-only, and generated code still
waits for your approval.
