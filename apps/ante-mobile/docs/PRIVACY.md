# Ante Mobile privacy policy — draft

Roguelite Labs publishes Ante Mobile, a companion for Ante Desktop and Ante Box. To open a live workspace for the first time, you need to pair with a compatible host. You can paste a private desktop invitation or enter a Box name and code without using the camera.

## Practice on this device

**Look around first** opens a fictional project. The practice feature handles supported requests on your device without an AI provider or host. It keeps its edits and drafts in memory until you leave. Practice messages never become a message to your Mac or Box.

## What happens when you connect

Pairing exchanges device identity and connection information with the host you choose. The phone keeps its private pairing key in the iOS Keychain. The desktop lists your paired phone by name. Keep invitations private. Someone with a valid invitation could gain workspace access. Choosing which projects appear on your phone does not restrict that access.

Ante Mobile uses an encrypted connection to your host to display projects, conversations, files, changes and account information. When you send a message, attachment or instruction, your host receives it and can act on it. Depending on the host's configuration, connected tools may also receive this content. Check the host and provider policies before sending sensitive information. If you connect an account on a supported Box, authorization opens with the selected provider, and the Box stores the resulting credentials. If you enter a provider API key instead, the app sends it over the encrypted connection to the Box, which checks it with the provider and stores it. The app does not keep a copy. If you use Tailscale, its network service is also involved.

## Sharing with AI providers

When you ask Ante to work from your phone, the host sends your messages, answers, attachments, conversation history and the project files, changes and command output Ante uses to the AI provider configured on that host, such as Anthropic or OpenAI. The app asks for your agreement once for each host before it sends anything that starts this. If you choose **Not now**, you can still read, stop agents and deny requests. Change your choice in **Settings → AI data sharing**. Choose **Stop sharing from this phone** to withdraw agreement for future requests to this host. This leaves work already running on the host unchanged.

## Device features

- Camera access lets you scan a pairing QR code. Local Network access lets the app reach a nearby host.
- You can choose photos for messages or project backgrounds. Sending an attachment shares it with the host.
- On supported devices, the app uses the microphone and Apple's on-device transcription to turn speech into editable text. Review it before sending. Keyboard dictation is a separate system feature.
- App lock is off until you turn it on. It uses device authentication. iOS checks your identity, not Ante Mobile.
- Local notifications can show session activity on your lock screen. Adjust previews or disable alerts in iOS Settings.

## Storage and removal

The phone can retain workspace lists, cached conversations, unsent message text, reactions, project backgrounds and preferences between visits. Backups of your phone may include this content. In Ante Mobile Settings, choose **Forget this desktop** to remove the local pairing, phone identity and that desktop's saved workspace data. **Disconnect**, or pairing with another host, keeps that saved data on the phone, and it can no longer be erased from Settings until you pair with the same host again; choose Forget first if you want it gone. Check the result and retry if removal was incomplete. App-wide preferences remain.

Separately, remove the phone on the desktop to revoke access. Revocation does not remotely wipe the phone. Neither step deletes original projects, host conversations or copies held by providers. Contact the host administrator or provider about those records.

For privacy questions or requests about information you sent to Roguelite Labs, email [support@example.invalid](mailto:support@example.invalid). Do not send pairing codes or workspace contents.
