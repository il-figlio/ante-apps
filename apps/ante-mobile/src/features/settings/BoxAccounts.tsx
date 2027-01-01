import * as Linking from "expo-linking";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Image,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";
import { useConnection } from "@/features/connection/ConnectionProvider";
import { displayHostName } from "@/features/connection/invitation";
import { LinkError, refusalCodeOf } from "@/features/connection/linkError";
import { request, type Pairing } from "@/features/connection/nativeLink";
import { hasCapability } from "@/features/workspace/capabilities";
import { themedStyles, useColors } from "@/ui/theme";
import { SettingsRow } from "./SettingsUI";
import anthropic from "../../../assets/images/anthropic.png";
import openai from "../../../assets/images/openai.png";
import antix from "../../../assets/images/icon.png";

const providers = [
  {
    name: "anthropic",
    icon: anthropic,
    title: "Anthropic",
    authorize: "https://claude.com/cai/oauth/authorize?",
  },
  {
    name: "openai",
    icon: openai,
    title: "OpenAI",
    authorize: "https://auth.openai.com/oauth/authorize?",
  },
  {
    name: "antix",
    icon: antix,
    title: "Antix",
    authorize: "https://antix.antigma.ai/oauth/authorize?",
  },
];
type Accounts = {
  accounts: string[];
  selected: string | null;
  /** Providers this Box offers account sign-in for. An older Box doesn't say, and offers them all. */
  signIn?: string[];
};
const FLOW_SECONDS = 5 * 60;
type Flow = { id: string; url: string; expiresAt: number };

// The Box's replies are untrusted: a malformed one is an error, never a crash.
function accounts(value: unknown): Accounts {
  const v = value as Partial<Accounts> | null;
  if (
    !Array.isArray(v?.accounts) ||
    !v.accounts.every((a) => typeof a === "string") ||
    (v.selected != null && typeof v.selected !== "string") ||
    (v.signIn != null && (!Array.isArray(v.signIn) || !v.signIn.every((p) => typeof p === "string")))
  )
    throw new Error("Unexpected accounts reply");
  return { accounts: v.accounts, selected: v.selected ?? null, ...(v.signIn ? { signIn: v.signIn } : {}) };
}

export async function listBoxAccounts(pairing: Pairing) {
  return accounts(await request<unknown>(pairing, "boxAuth.list"));
}

function flowOf(value: unknown): Flow {
  const v = value as Partial<Flow> | null;
  if (typeof v?.id !== "string" || !v.id || typeof v.url !== "string")
    throw new Error("Unexpected sign-in reply");
  return { id: v.id, url: v.url, expiresAt: Date.now() + FLOW_SECONDS * 1000 };
}

/** The Box answered, and said why not: its words, rather than a guess about the connection. */
class BoxRefused extends Error {}

export function BoxAccounts({ pairing }: { pairing: Pairing }) {
  const boxName = displayHostName(pairing.desktop.name);
  const { catalog, connected } = useConnection();
  const enabled = connected && hasCapability(catalog, "boxAuth");
  const supportsKeys = enabled && hasCapability(catalog, "boxApiKeys");
  const styles = useStyles();
  const colors = useColors();
  const [saved, setSaved] = useState<Accounts>();
  const [provider, setProvider] = useState<(typeof providers)[number]>();
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [useKey, setUseKey] = useState(false);
  const [flow, setFlow] = useState<Flow>();
  const [secondsLeft, setSecondsLeft] = useState(FLOW_SECONDS);
  const [callback, setCallback] = useState("");
  const [busy, setBusy] = useState(false);
  const canSignIn = !provider || !saved?.signIn || saved.signIn.includes(provider.name);
  // Antix has no API keys, so there the Box's own refusal says it.
  const byKey = useKey || (!canSignIn && provider?.name !== "antix");
  const disabled =
    !enabled ||
    busy ||
    (!!flow && !callback.trim()) ||
    (byKey && (!supportsKeys || !key.trim()));
  const [error, setError] = useState("");
  const active = useRef(false);
  const running = useRef(false);
  // The Box flow that is open and not being finished; only it may be cancelled.
  const open = useRef<Flow>(undefined);
  // Bumped by every reply that changes the accounts, so a slower list reply can't undo it.
  const changes = useRef(0);
  const name = label.trim()
    ? `${provider?.name}/${label.trim()}`
    : provider?.name;

  const cancelOpen = useCallback(() => {
    const id = open.current?.id;
    open.current = undefined;
    if (id) void request(pairing, "boxAuth.cancel", { id }).catch(() => {});
  }, [pairing]);
  function update(next: Accounts) {
    changes.current++;
    // Only the list says which sign-ins there are.
    setSaved((previous) => ({ signIn: previous?.signIn, ...next }));
  }
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      cancelOpen();
    };
  }, [cancelOpen]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const at = changes.current;
    listBoxAccounts(pairing).then(
      (list) => {
        if (current && changes.current === at) {
          setSaved(list);
          setError("");
        }
      },
      () => {
        if (current && changes.current === at)
          setError("Couldn’t load accounts. Reopen Providers to retry.");
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, pairing]);

  // Browser time counts even when the OS suspends JS timers. Check the same
  // deadline on resume and before either action, never after Finish takes over.
  const checkDeadline = useCallback(() => {
    if (!flow || open.current !== flow) return false;
    const remaining = Math.ceil((flow.expiresAt - Date.now()) / 1000);
    if (remaining > 0) {
      setSecondsLeft(remaining);
      return true;
    }
    cancelOpen();
    setFlow(undefined);
    setCallback("");
    setError("Sign-in expired. Start again.");
    return false;
  }, [flow, cancelOpen]);
  useEffect(() => {
    if (!flow) return;
    const timer = setInterval(checkDeadline, 1000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") checkDeadline();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [flow, checkDeadline]);

  function reset() {
    cancelOpen();
    setProvider(undefined);
    setFlow(undefined);
    setCallback("");
    setLabel("");
    setKey("");
    setUseKey(false);
    setError("");
  }
  async function run(action: () => Promise<unknown>) {
    if (!enabled || running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(
        reason instanceof BoxRefused
          ? reason.message
          : "Couldn’t connect this provider. Check your connection and try again.",
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  async function begin() {
    if (!provider) return;
    if (
      label.trim() &&
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(label.trim())
    ) {
      setError(
        "Start with a letter or number. Use up to 64 letters, numbers, dots, dashes or underscores.",
      );
      return;
    }
    if (byKey) {
      if (!supportsKeys || provider.name === "antix" || !key.trim()) return;
      setKey("");
      update(
        accounts(
          await request<unknown>(pairing, "boxAuth.addKey", {
            name,
            key: key.trim(),
          }).catch((reason) => {
            // The Box answered: it says why the provider refused the key.
            throw reason instanceof LinkError && reason.origin === "desktop"
              ? new BoxRefused(`The key wasn’t saved. ${reason.message}`)
              : reason;
          }),
        ),
      );
      reset();
      return;
    }
    const next = flowOf(
      await request<unknown>(pairing, "boxAuth.begin", { name }).catch((reason) => {
        throw refusalCodeOf(reason) === "refused" ? new BoxRefused(reason.message) : reason;
      }),
    );
    open.current = next;
    if (!next.url.startsWith(provider.authorize)) {
      cancelOpen();
      throw new Error("Unexpected sign-in page");
    }
    if (!active.current) {
      cancelOpen();
      return;
    }
    setSecondsLeft(FLOW_SECONDS);
    setFlow(next);
    await Linking.openURL(next.url);
  }
  async function finish() {
    if (!flow || !checkDeadline()) return;
    const prefix =
      provider?.name === "openai"
        ? "http://localhost:1455/auth/callback?"
        : "http://localhost:1455/callback?";
    if (!callback.trim().startsWith(prefix)) {
      setError(
        "Paste the full address after signing in, starting with http://localhost:1455/.",
      );
      return;
    }
    setCallback("");
    // Finish consumes the flow: from here no expiry, Cancel or unmount cancels it.
    open.current = undefined;
    try {
      update(
        accounts(
          await request<unknown>(pairing, "boxAuth.finish", {
            id: flow.id,
            callback: callback.trim(),
          }),
        ),
      );
      reset();
    } catch (reason) {
      void request(pairing, "boxAuth.cancel", { id: flow.id }).catch(() => {});
      throw reason;
    } finally {
      setFlow(undefined);
    }
  }
  return (
    <View style={styles.body}>
      <View style={styles.titleRow}>
        {provider && (
          <Image
            source={provider.icon}
            style={styles.logo}
            accessible={false}
          />
        )}
        <Text style={styles.title}>
          {provider?.title ?? "Inference providers"}
        </Text>
      </View>
      <Text style={styles.note}>
        Credentials are saved on {boxName}. Only use a Box you trust. Your
        messages, attachments and the project content agents read are sent to
        the provider you choose.
      </Text>
      {!provider ? (
        <>
          <Text style={styles.note}>
            Choose a provider for new chats. Existing chats keep their provider.
          </Text>
          {saved?.accounts.length ? (
            <View style={styles.card}>
              {saved.accounts.map((account) => {
                const [profile, tag] = account
                  .replace(/^secret:/, "")
                  .split("/");
                const source = providers.find((p) => p.name === profile);
                const title = source?.title ?? profile;
                const method = account.startsWith("secret:")
                  ? "API key"
                  : profile === "anthropic" || profile === "openai" ? "Subscription" : "Sign-in";
                const detail = tag ? `${method} · ${tag}` : method;
                const action = account === saved.selected ? "Selected" : "Use";
                return (
                  <SettingsRow
                    key={account}
                    icon={
                      source && (
                        <Image
                          source={source.icon}
                          style={styles.logo}
                          accessible={false}
                        />
                      )
                    }
                    label={title}
                    detail={detail}
                    wrapText
                    value={action}
                    accessibilityLabel={`${title} · ${detail}, ${action}`}
                    showChevron={false}
                    onPress={() =>
                      void run(async () =>
                        update(
                          accounts(
                            await request<unknown>(pairing, "boxAuth.select", {
                              name: account,
                            }),
                          ),
                        ),
                      )
                    }
                  />
                );
              })}
            </View>
          ) : null}
          <Text style={styles.heading}>Connect a provider</Text>
          <View style={styles.card}>
            {providers.map((p) => (
              <SettingsRow
                key={p.name}
                icon={
                  <Image
                    source={p.icon}
                    style={styles.logo}
                    accessible={false}
                  />
                }
                label={p.title}
                onPress={() => {
                  if (!busy && enabled) {
                    setError("");
                    setProvider(p);
                  }
                }}
              />
            ))}
          </View>
        </>
      ) : (
        <>
          {flow ? (
            <>
              <Text style={styles.note}>
                Paste the full localhost address from your browser to finish
                signing in on {boxName}. Don’t share it with anyone.
              </Text>
              <Text style={styles.countdown}>
                {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")} remaining
              </Text>
              <TextInput
                accessibilityLabel="Redirect address"
                placeholder="Paste redirect address"
                placeholderTextColor={colors.muted}
                style={styles.input}
                value={callback}
                onChangeText={setCallback}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!busy}
                secureTextEntry
                maxLength={8192}
              />
              <Text
                style={styles.link}
                accessibilityRole="link"
                onPress={() => {
                  if (checkDeadline()) void run(() => Linking.openURL(flow.url));
                }}
              >
                Reopen sign-in page
              </Text>
            </>
          ) : (
            <>
              {supportsKeys && canSignIn && provider.name !== "antix" && (
                <View style={styles.titleRow}>
                  {["Subscription", "API key"].map((title, index) => (
                    <Pressable
                      key={title}
                      accessibilityRole="button"
                      disabled={busy}
                      accessibilityState={{
                        selected: byKey === (index === 1),
                      }}
                      style={[
                        styles.mode,
                        byKey === (index === 1) && styles.selected,
                      ]}
                      onPress={() => {
                        setUseKey(index === 1);
                        setKey("");
                        setError("");
                      }}
                    >
                      <Text style={styles.modeLabel}>{title}</Text>
                    </Pressable>
                  ))}
                </View>
              )}
              {byKey && (
                <TextInput
                  accessibilityLabel="Provider API key"
                  placeholder="Paste API key"
                  placeholderTextColor={colors.muted}
                  secureTextEntry
                  autoCorrect={false}
                  autoCapitalize="none"
                  autoComplete="off"
                  maxLength={4096}
                  editable={!busy}
                  style={styles.input}
                  value={key}
                  onChangeText={setKey}
                />
              )}
              <Text style={styles.note}>
                {byKey
                  ? `Use your ${provider.title} API key.`
                  : provider.name === "antix"
                    ? "Sign in to Antix."
                    : `Sign in with your ${provider.name === "openai" ? "ChatGPT" : "Claude"} subscription.`}{" "}
                Add a label to tell accounts apart.
              </Text>
              <TextInput
                accessibilityLabel="Account label"
                placeholder="Label (optional), e.g. personal"
                placeholderTextColor={colors.muted}
                style={styles.input}
                value={label}
                onChangeText={setLabel}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={64}
                editable={!busy}
              />
              {!byKey && (
                <Text style={styles.note}>
                  After sign-in, your browser will redirect to localhost:1455 on
                  this phone. The page may not load. That’s expected. Copy the
                  full address from the address bar and paste it here within five
                  minutes.
                </Text>
              )}
              <Text style={styles.note}>
                {byKey
                  ? saved?.accounts.includes(`secret:${name}`)
                    ? "This will replace the saved API key on this Box."
                    : "Ante saves this key on your Box for new chats."
                  : saved?.accounts.includes(name ?? "")
                    ? `This will reconnect ${name}.`
                    : `New chats will use ${name}.`}
              </Text>
            </>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={disabled}
            onPress={() => void run(flow ? finish : begin)}
            style={[styles.button, disabled && styles.disabled]}
          >
            <Text style={styles.action}>
              {flow
                ? "Finish sign-in"
                : byKey
                  ? "Save API key"
                  : `Continue with ${provider.title}`}
            </Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={busy} onPress={reset}>
            <Text style={styles.cancel}>Cancel</Text>
          </Pressable>
        </>
      )}
      {busy && <ActivityIndicator color={colors.muted} />}
      {!enabled || error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {!enabled ? "Reconnect to your Box to continue." : error}
        </Text>
      ) : null}
    </View>
  );
}

const useStyles = themedStyles((c) => ({
  body: { gap: 14, paddingTop: 20 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 10 },
  logo: { width: 22, height: 22, borderRadius: 6 },
  mode: {
    flex: 1,
    borderColor: c.muted,
    borderWidth: 1,
    borderRadius: 22,
    minHeight: 44,
    justifyContent: "center",
  },
  selected: { borderColor: c.accent, backgroundColor: c.surface },
  modeLabel: { textAlign: "center", color: c.content, fontWeight: "600" },
  title: { fontSize: 23, fontWeight: "600", color: c.content },
  heading: { fontSize: 15, color: c.muted, marginTop: 8 },
  note: { fontSize: 15, lineHeight: 21, color: c.muted },
  card: { borderRadius: 18, backgroundColor: c.surface, paddingHorizontal: 16 },
  input: {
    color: c.content,
    backgroundColor: c.surface,
    borderRadius: 14,
    padding: 16,
    fontSize: 16,
  },
  countdown: { color: c.content, fontSize: 16, fontVariant: ["tabular-nums"] },
  link: { color: c.accent, fontSize: 16, paddingVertical: 6 },
  button: {
    backgroundColor: c.content,
    borderRadius: 25,
    padding: 15,
    marginTop: 8,
  },
  disabled: { opacity: 0.45 },
  action: {
    textAlign: "center",
    color: c.inverse,
    fontSize: 16,
    fontWeight: "600",
  },
  cancel: {
    textAlign: "center",
    color: c.content,
    fontSize: 16,
    paddingVertical: 12,
  },
  error: { color: c.deletions, fontSize: 15 },
}));
