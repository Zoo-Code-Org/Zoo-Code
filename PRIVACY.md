# Zoo Code Privacy Policy

**Last Updated: December 29th, 2026**

Zoo Code respects your privacy and is committed to transparency about how we
handle your data. Below is a simple breakdown of where key pieces of data
go—and, importantly, where they don't.

## **Where Your Data Goes (And Where It Doesn’t)**

- **Code & Files**: Zoo Code accesses files on your local machine when needed
  for AI-assisted features. When you send commands to Zoo Code, relevant files
  may be transmitted to your chosen AI model provider (e.g., OpenAI, Anthropic,
  OpenRouter) to generate responses. If you select Zoo Code Cloud as the model
  provider (proxy mode), your code may transit Zoo Code servers only to forward
  it to the upstream provider. We do not store your code; it is deleted
  immediately after forwarding. Otherwise, your code is sent directly to the
  provider. AI providers may store data per their privacy policies. Remote
  control, described below, is separate: that task transcript is stored for 7
  days.
- **Commands**: Any commands executed through Zoo Code happen on your local
  environment. However, when you use AI-powered features, the relevant code and
  context from your commands may be transmitted to your chosen AI model provider
  (e.g., OpenAI, Anthropic, OpenRouter) to generate responses. We do not store
  that model-request context, but AI providers may process it per their privacy
  policies. Remote control, described below, is separate: that task transcript
  is stored for 7 days after it was last sent.
- **Prompts & AI Requests**: When you use AI-powered features, your prompts and
  relevant project context are sent to your chosen AI model provider (e.g.,
  OpenAI, Anthropic, OpenRouter) to generate responses. We do not store or
  process this data. These AI providers have their own privacy policies and may
  store data per their terms of service. If you choose Zoo Code Cloud as the
  provider (proxy mode), prompts may transit Zoo Code servers only to forward
  them to the upstream model and are not stored. Remote control, described
  below, is separate: that task transcript is stored for 7 days after it was
  last sent.
- **Remote control**: Turning on remote control is optional. When you do, Zoo
  Code sends that task's conversation, the file contents included in the task,
  and command output to your Zoo account. Zoo stores that transcript for 7 days
  after it was last sent, so you can view the task and approve, reply, or
  otherwise control it from the Zoo dashboard, then deletes it. This storage is
  separate from model-provider requests and from telemetry. The transcript also
  covers subtasks the task starts, images in it and the model's reasoning. Tasks
  you start from the dashboard join the session and are stored in the same way.
  In a long conversation only the newest messages may be sent, and very large
  content is shortened or left out. While the session is on, Zoo Code also sends
  your workspace folder's name, your editor's name, the extension version, the
  current model, and the names and descriptions of your modes, so the dashboard
  can show them. Ending the remote session stops further uploads, after one last
  notice that this window is offline. That notice repeats your workspace
  folder's name, your editor's name and the extension version. An upload that is
  already under way when you end the session can still finish.
- **API Keys & Credentials**: If you enter an API key (e.g., to connect an AI
  model), it is stored locally on your device and never sent to us or any third
  party, except the provider you have chosen.
- **Telemetry (Usage Data)**: We collect feature usage and error data to help us
  improve Zoo Code. This telemetry is powered by PostHog and includes a salted
  hash of your VS Code machine ID, feature usage patterns, and exception
  reports. The hashed ID is a persistent identifier and may be personal data in
  some jurisdictions. The raw machine ID never leaves your device. We use the
  hashed ID only for product analytics and error grouping.
  PostHog event data is retained for 12 months under our current project
  configuration. This PostHog-based telemetry does **not** collect your code or AI
  prompts. Telemetry is off until you turn it on. To allow it, select the telemetry checkbox in
  the settings or choose "Accept" in the notice shown on first use. The notice
  remains until you explicitly Accept or Decline. If you decline, or make no
  choice, Zoo Code sends no telemetry. Telemetry also follows VS Code's own
  global telemetry setting: if you turn that off, Zoo Code stops sending
  telemetry right away, even if you selected the Zoo Code telemetry checkbox.
- **Marketplace Requests**: When you browse or search the Marketplace for Model
  Configuration Profiles (MCPs) or Custom Modes, Zoo Code makes a secure API
  call to Zoo Code's backend servers to retrieve listing information. These
  requests send only the query parameters (e.g., extension version, search term)
  necessary to fulfill the request and do not include your code, prompts, or
  personally identifiable information.

## **How We Use Your Data (If Collected)**

- We use telemetry to understand feature usage and improve Zoo Code.
- We do **not** sell or share your data.
- We do **not** train any models on your data.

## **Your Choices & Control**

- You can run models locally to prevent data being sent to third-parties.
- Telemetry helps us improve Zoo Code. You can turn it on or off at any time
  through the settings.
- You can delete Zoo Code to stop all data collection.

## **Security & Updates**

We take reasonable measures to secure your data, but no system is 100% secure.
If our privacy policy changes, we will notify you within the extension.

## **Contact Us**

For any privacy-related questions, reach out to us at support@zoocode.dev.

---

By using Zoo Code, you agree to this Privacy Policy.
