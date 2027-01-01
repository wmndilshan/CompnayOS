import { createFileRoute, Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { Alert, Box, Button, Container, Form, FormField, Header, Input, SpaceBetween } from "@cloudscape-design/components";
import { authClient } from "@/lib/auth/client";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/login")({ component: LoginPage });

function LoginPage() {
  const { user } = useCurrentUserState();
  const [registering, setRegistering] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to="/" />;

  const submit = async () => {
    setBusy(true);
    setError(null);
    const result = registering ? await authClient.signUp.email({ name, email, password }) : await authClient.signIn.email({ email, password });
    setBusy(false);
    if (result.error) setError(result.error.message ?? "Sign-in failed.");
  };

  return (
    <Box margin={{ top: "xxxl" }} padding="l">
      <div style={{ maxWidth: 440, margin: "0 auto" }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Form
            actions={
              <SpaceBetween direction="horizontal" size="xs">
                <Button formAction="none" variant="link" onClick={() => setRegistering(!registering)}>{registering ? "I have an account" : "Create an account"}</Button>
                <Button variant="primary" loading={busy} disabled={!email || !password || (registering && !name)}>{registering ? "Create account" : "Sign in"}</Button>
              </SpaceBetween>
            }
          >
            <Container header={<Header variant="h1">{registering ? "Create an account" : "Sign in"}</Header>}>
              <SpaceBetween size="m">
                {error ? <Alert type="error">{error}</Alert> : null}
                {registering ? <FormField label="Name"><Input value={name} autoComplete="name" onChange={(e) => setName(e.detail.value)} /></FormField> : null}
                <FormField label="Email"><Input value={email} type="email" autoComplete="email" onChange={(e) => setEmail(e.detail.value)} /></FormField>
                <FormField label="Password" constraintText={registering ? "At least 8 characters." : undefined}>
                  <Input value={password} type="password" autoComplete={registering ? "new-password" : "current-password"} onChange={(e) => setPassword(e.detail.value)} />
                </FormField>
              </SpaceBetween>
            </Container>
          </Form>
        </form>
      </div>
    </Box>
  );
}
