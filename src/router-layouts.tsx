import { Suspense, forwardRef, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useAuth } from "@workos-inc/authkit-react";
import { useConvexAuth, useConvexConnectionState } from "convex/react";
import {
  Navigate,
  Outlet,
  Link,
  isRouteErrorResponse,
  useLocation,
  useRouteError,
  useSearchParams,
} from "react-router-dom";
import { ArrowsClockwiseIcon, HouseIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { AppNotice } from "@/components/app-notice";
import { Logo } from "@/components/logo";
import { ScreenState } from "@/components/screen-state";
import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { isDemoMode, useViewerAccess } from "@/hooks/use-viewer-access";
import { hasWorkOSSessionHint } from "@/lib/auth-session-hint";
import { readString, removeKey, writeString } from "@/lib/storage";
import { useConvexAuthStatus } from "@/providers/convex-provider-with-auth-kit";
import { AUTH_CALLBACK_PATH, DEFAULT_AUTHENTICATED_PATH, LANDING_PATH, isProtectedReturnTo } from "@/route-paths";
import { HomePage } from "@/pages/home";

const MAX_CALLBACK_ERROR_DESCRIPTION_LENGTH = 240;
const DEMO_BANNER_HEIGHT_CSS_VAR = "--systify-demo-banner-height";
const CONVEX_CONNECTION_NOTICE_DELAY_MS = 4_000;
const AUTH_LOADING_RETRY_DELAY_MS = 8_000;

/**
 * sessionStorage key used to remember the protected URL an unauthenticated
 * user attempted to visit, so AuthCallbackRoute can return them there after
 * sign-in. Exported so tests assert against the same constant the
 * implementation uses (no magic-string drift).
 */
export const AUTH_RETURN_TO_KEY = "systify.auth.returnTo";

export function AppLayout() {
  const { authError } = useConvexAuthStatus();
  const convexConnectionIssue = useConvexConnectionIssue();
  const { signOut } = useAuth();

  return (
    <div className="relative flex h-dvh overflow-hidden bg-background">
      {authError || convexConnectionIssue ? (
        <div className="absolute inset-x-0 top-0 z-10 flex flex-col gap-2 border-b border-border bg-background/95 px-4 py-3 shadow-sm backdrop-blur">
          {authError ? (
            <AppNotice
              title="Authentication error"
              message={authError}
              tone="error"
              actionLabel="Sign in again"
              onAction={() => void signOut()}
            />
          ) : null}
          {convexConnectionIssue ? (
            <AppNotice
              title="Connection interrupted"
              message="Systify is having trouble reaching Convex. Live data may be stale while the app reconnects."
              tone="warning"
              actionLabel="Refresh page"
              onAction={() => window.location.reload()}
            />
          ) : null}
        </div>
      ) : null}
      <Outlet />
    </div>
  );
}

function useConvexConnectionIssue() {
  const connectionState = useConvexConnectionState();
  const [delayedIssueKey, setDelayedIssueKey] = useState<string | null>(null);
  const shouldWatchConnection =
    !connectionState.isWebSocketConnected &&
    (connectionState.hasEverConnected || connectionState.connectionRetries > 0 || connectionState.hasInflightRequests);
  const issueKey = `${connectionState.connectionCount}:${connectionState.connectionRetries}`;

  useEffect(() => {
    if (!shouldWatchConnection || connectionState.connectionRetries >= 2) {
      return;
    }

    const timer = window.setTimeout(() => {
      setDelayedIssueKey(issueKey);
    }, CONVEX_CONNECTION_NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [connectionState.connectionRetries, issueKey, shouldWatchConnection]);

  return shouldWatchConnection && (connectionState.connectionRetries >= 2 || delayedIssueKey === issueKey)
    ? connectionState
    : null;
}

export function RouterHydrateFallback() {
  return null;
}

export function LandingRoute() {
  const { isAuthenticated, isLoading } = useConvexAuth();

  // Auth confirmed — redirect logged-in users to the app.
  if (!isLoading && isAuthenticated) {
    return <Navigate to={DEFAULT_AUTHENTICATED_PATH} replace />;
  }

  // Auth still resolving but the WorkOS session cookie says this browser
  // was signed in last time. Render the auth-loading screen instead of
  // HomePage so returning users don't see a marketing-page flash before
  // we redirect them to /chat — the cookie is the same synchronous signal
  // the WorkOS SDK uses to decide whether to refresh a session on boot.
  if (isLoading && hasWorkOSSessionHint()) {
    return <AuthLoadingScreen />;
  }

  // Render the static home page immediately, even while auth is still
  // loading. The home page is fully static (no auth, no data fetching),
  // so there's no reason to block rendering behind an auth check.
  return <HomePage />;
}

export function ProtectedLayout() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const location = useLocation();
  const attemptedPath = `${location.pathname}${location.search}${location.hash}`;
  const viewerAccess = useViewerAccess({ enabled: !isLoading && isAuthenticated });
  const expiresAt = viewerAccess?.demoExpiresAt;
  const isDemo = typeof expiresAt === "number" || isDemoMode(viewerAccess);
  const expired = viewerAccess?.demoExpired;
  const { signOut } = useAuth();
  useEffect(() => {
    if (typeof expiresAt !== "number") return;
    const timer = window.setTimeout(() => void signOut(), expired ? 0 : Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, expired, signOut]);
  const demoBannerRef = useRef<HTMLDivElement | null>(null);
  useDemoBannerViewportOffset(isDemo, demoBannerRef);

  // Persist the attempted protected path so AuthCallbackRoute can return the
  // user there after sign-in. Two reasons this lives in a committed effect
  // rather than the render path:
  //   1. Writing to sessionStorage during render is a side effect; under
  //      concurrent rendering / Strict Mode the same render can run twice
  //      and we'd write the same value redundantly.
  //   2. We must wait for `isLoading` to settle before persisting, otherwise
  //      we'd stash a "return-to" entry for a user who is actually already
  //      authenticated (initial `isAuthenticated` is `false` simply because
  //      the auth check hasn't completed yet) and never clean it up — the
  //      callback-side cleanup only runs on the auth callback route.
  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      persistAuthReturnTo(attemptedPath);
    }
  }, [isLoading, isAuthenticated, attemptedPath]);

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (!isAuthenticated) {
    return <Navigate to={LANDING_PATH} replace />;
  }

  if (!viewerAccess || expiresAt === null || expired) {
    return <AuthLoadingScreen />;
  }

  // SidebarProvider lives here, above the route Outlet, so it stays mounted
  // across protected-route navigation. With it inside each page, navigating
  // from a page that renders Sidebar (/chat, /discuss, /library) into one
  // that doesn't (/archive, /resources) unmounted the provider mid-open
  // and stranded Radix's mobile-Sheet overlay + scroll lock on the
  // destination page. Hoisting it lets the pathname effect inside the
  // provider observe the route change and close the Sheet cleanly.
  return (
    <SidebarProvider>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {isDemo ? <DemoModeBanner ref={demoBannerRef} expiresAt={expiresAt} /> : null}
        <Suspense fallback={<RouteLoadingScreen description="Loading your chat." />}>
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <Outlet />
          </div>
        </Suspense>
      </div>
    </SidebarProvider>
  );
}

function useDemoBannerViewportOffset(isActive: boolean, bannerRef: RefObject<HTMLElement | null>) {
  // useLayoutEffect (not useEffect) so the banner-height CSS var is committed
  // before the browser paints the first frame. With useEffect the offset was
  // applied one frame late, so demo-mode content rendered at the wrong vertical
  // position for a frame and then shifted down once the var landed. Safe in
  // this SPA — there is no SSR pass to warn about.
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!isActive) {
      root.style.removeProperty(DEMO_BANNER_HEIGHT_CSS_VAR);
      return;
    }

    const syncBannerHeight = () => {
      const height = bannerRef.current?.getBoundingClientRect().height ?? 0;
      root.style.setProperty(DEMO_BANNER_HEIGHT_CSS_VAR, `${Math.ceil(height)}px`);
    };

    syncBannerHeight();

    const banner = bannerRef.current;
    if (typeof ResizeObserver !== "undefined" && banner) {
      const observer = new ResizeObserver(syncBannerHeight);
      observer.observe(banner);
      window.addEventListener("resize", syncBannerHeight);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", syncBannerHeight);
        root.style.removeProperty(DEMO_BANNER_HEIGHT_CSS_VAR);
      };
    }

    window.addEventListener("resize", syncBannerHeight);
    return () => {
      window.removeEventListener("resize", syncBannerHeight);
      root.style.removeProperty(DEMO_BANNER_HEIGHT_CSS_VAR);
    };
  }, [isActive, bannerRef]);
}

const DemoModeBanner = forwardRef<HTMLDivElement, { expiresAt?: number }>(function DemoModeBanner({ expiresAt }, ref) {
  return (
    <div
      ref={ref}
      className="shrink-0 border-b border-warning/35 bg-warning/15 px-3 py-2 text-foreground"
      role="status"
    >
      <div className="mx-auto flex w-full max-w-7xl items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:justify-center sm:gap-3">
          <div className="inline-flex w-fit shrink-0 items-center gap-2 border border-warning/40 bg-warning/15 px-2 py-1 text-[11px] font-bold uppercase leading-none tracking-normal">
            <WarningCircleIcon size={14} weight="fill" className="shrink-0 text-warning" aria-hidden="true" />
            <span>Demo Mode</span>
          </div>
          <p className="min-w-0 text-xs font-medium leading-5 text-muted-foreground sm:text-center">
            {expiresAt !== undefined ? (
              <>
                Your demo account and data will be deleted 24 hours after signup, on{" "}
                {new Date(expiresAt).toLocaleString()}. Continued use won’t extend this deadline.
              </>
            ) : (
              "Cost-incurring features are disabled, including messages, live source sessions, Design Docs generation, premium models, high reasoning, and embedding-backed indexing."
            )}
          </p>
        </div>
      </div>
    </div>
  );
});

/**
 * Starts AuthKit sign-in as soon as the session check settles. See
 * `LOGIN_ROUTE_SEGMENT` for who sends users here.
 */
export function LoginRoute() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const { signIn } = useAuth();
  const [signInFailed, setSignInFailed] = useState(false);
  // Each `signIn()` call replaces the stored PKCE verifier, so an effect re-run
  // (Strict Mode, a new `signIn` identity) must not start a second attempt.
  const hasStartedRef = useRef(false);

  useEffect(() => {
    if (isLoading || isAuthenticated || hasStartedRef.current) {
      return;
    }
    hasStartedRef.current = true;
    signIn().catch((error: unknown) => {
      console.error("Failed to start WorkOS sign-in:", error);
      setSignInFailed(true);
    });
  }, [isAuthenticated, isLoading, signIn]);

  if (!isLoading && isAuthenticated) {
    return <Navigate to={DEFAULT_AUTHENTICATED_PATH} replace />;
  }

  if (signInFailed) {
    return (
      <ScreenState
        title="We could not start sign-in"
        description="Please retry. If this keeps happening, return home and sign in from there."
        actions={
          <>
            <Button asChild variant="secondary">
              <Link to={LANDING_PATH} replace>
                Back to home
              </Link>
            </Button>
            <Button onClick={() => window.location.reload()}>Retry</Button>
          </>
        }
      />
    );
  }

  return (
    <ScreenState
      title="Redirecting to sign-in…"
      description="If nothing happens after a few seconds, reload this page."
      actions={
        <Button variant="secondary" onClick={() => window.location.reload()}>
          Reload page
        </Button>
      }
      isLoading
    />
  );
}

export function AuthCallbackRoute() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const [searchParams] = useSearchParams();
  const [loadingStartedAt] = useState(() => Date.now());
  const [elapsedMs, setElapsedMs] = useState(0);
  const callbackError = searchParams.get("error");
  const callbackErrorDescription = searchParams.get("error_description");
  // Read the stored destination exactly once at mount. `useState`'s lazy
  // initializer (unlike `useMemo`) is guaranteed not to re-run, so the value
  // is stable for the component's lifetime even if React decides to discard
  // memoized values.
  const [returnTo] = useState(() => getStoredReturnTo());

  useEffect(() => {
    if (!isLoading) {
      return;
    }
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - loadingStartedAt);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLoading, loadingStartedAt]);

  useEffect(() => {
    if (isAuthenticated) {
      removeStoredReturnTo();
    }
  }, [isAuthenticated]);

  if (isLoading) {
    const isSlow = elapsedMs >= 8_000;
    const description =
      elapsedMs < 4_000
        ? "Finishing sign-in and validating your session."
        : elapsedMs < 8_000
          ? "Still syncing your account and permissions. This usually takes a few more seconds."
          : "This is taking longer than expected. You can retry the sign-in check.";

    return (
      <div className="flex h-full w-full items-center justify-center px-6">
        <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-center">
          <h1 className="text-lg font-semibold text-foreground">Signing you in…</h1>
          <p className="mt-2 text-sm text-muted-foreground">{description}</p>
          {isSlow ? (
            <Button onClick={() => window.location.reload()} className="mt-5">
              Retry
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (isAuthenticated) {
    return <Navigate to={returnTo ?? DEFAULT_AUTHENTICATED_PATH} replace />;
  }

  const { title, description } = mapCallbackErrorToCopy({
    callbackError,
    callbackErrorDescription,
  });

  return (
    <div className="flex h-full w-full items-center justify-center px-6">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-center">
        <h1 className="text-lg font-semibold text-foreground">{title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">{description}</p>
        <div className="mt-5 flex items-center justify-center gap-3">
          <Button asChild variant="secondary">
            <Link to={LANDING_PATH} replace>
              Back to home
            </Link>
          </Button>
          <Button onClick={() => window.location.reload()}>Retry</Button>
        </div>
      </div>
    </div>
  );
}

export function RouteErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error)) {
    if (error.status === 404) {
      return <NotFoundRoute />;
    }

    return (
      <ScreenState
        title={`Request failed (${error.status})`}
        description={error.statusText || "Something unexpected happened while loading this page."}
        actions={<RouteErrorActions />}
      />
    );
  }

  return (
    <ScreenState
      title="Something went wrong"
      description="Please refresh this page. If the issue continues, return home and try again."
      actions={<RouteErrorActions />}
    />
  );
}

function RouteErrorActions() {
  const { isAuthenticated } = useConvexAuth();
  const destination = isAuthenticated ? DEFAULT_AUTHENTICATED_PATH : LANDING_PATH;
  const actionLabel = isAuthenticated ? "Back to chat" : "Back to home";

  return (
    <>
      <Button onClick={() => window.location.reload()}>
        <ArrowsClockwiseIcon data-icon="inline-start" weight="bold" />
        Refresh page
      </Button>
      <Button asChild variant="secondary">
        <Link to={destination}>
          <HouseIcon data-icon="inline-start" weight="bold" />
          {actionLabel}
        </Link>
      </Button>
    </>
  );
}

export function NotFoundRoute() {
  const { isAuthenticated } = useConvexAuth();
  const destination = isAuthenticated ? DEFAULT_AUTHENTICATED_PATH : LANDING_PATH;
  const actionLabel = isAuthenticated ? "Go to chat" : "Go to home";

  return (
    <div className="flex min-h-dvh w-full items-center justify-center px-6">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-center">
        <h1 className="text-lg font-semibold text-foreground">This page does not exist.</h1>
        <p className="mt-2 text-sm text-muted-foreground">The link may be outdated, or the page was moved.</p>
        <div className="mt-5 flex justify-center">
          <Button asChild>
            <Link to={destination}>{actionLabel}</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}

function AuthLoadingScreen() {
  const [showRetry, setShowRetry] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setShowRetry(true);
    }, AUTH_LOADING_RETRY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="flex min-h-dvh w-full flex-1 items-center justify-center bg-background px-6">
      <section aria-labelledby="auth-loading-title" className="flex w-full max-w-sm flex-col items-center text-center">
        <div role="status" aria-live="polite" className="flex flex-col items-center">
          <Logo size={42} className="mb-5" />
          <div className="mb-4 flex h-5 items-center justify-center text-primary">
            <Spinner size={18} />
          </div>
          <h1 id="auth-loading-title" className="text-base font-semibold leading-6 text-foreground">
            Restoring workspace
          </h1>
          <p className="mt-2 max-w-xs text-sm leading-6 text-muted-foreground">
            Checking your session, account access, and workspace permissions.
          </p>
        </div>
        {showRetry ? (
          <div className="mt-5 flex flex-col items-center gap-3">
            <p className="max-w-xs text-xs leading-5 text-muted-foreground">
              This is taking longer than expected. Refresh to retry the session check.
            </p>
            <Button size="sm" onClick={() => window.location.reload()}>
              Refresh page
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function RouteLoadingScreen({ description }: { description: string }) {
  return <ScreenState title="Loading…" description={description} isLoading />;
}

function getStoredReturnTo() {
  const value = readStoredReturnTo();
  if (!value) {
    return null;
  }
  const normalized = normalizeReturnTo(value);
  if (normalized === null) {
    removeStoredReturnTo();
    return null;
  }
  return normalized;
}

function mapCallbackErrorToCopy({
  callbackError,
  callbackErrorDescription,
}: {
  callbackError: string | null;
  callbackErrorDescription: string | null;
}) {
  const safeCallbackErrorDescription = normalizeCallbackErrorDescription(callbackErrorDescription);

  if (callbackError === "access_denied") {
    return {
      title: "Sign-in was cancelled",
      description: "You closed or denied the sign-in request. Try again when you are ready.",
    };
  }

  if (callbackError === "temporarily_unavailable" || callbackError === "server_error") {
    return {
      title: "Sign-in service is temporarily unavailable",
      description: "Please retry in a moment. If this keeps happening, return home and start sign-in again.",
    };
  }

  if (safeCallbackErrorDescription) {
    return {
      title: "We could not complete your sign-in",
      description: safeCallbackErrorDescription,
    };
  }

  if (callbackError) {
    return {
      title: "We could not complete your sign-in",
      description: `Sign-in returned an unexpected response (${callbackError}). Please retry.`,
    };
  }

  return {
    title: "Your sign-in session expired",
    description: "Please return home and start sign-in again.",
  };
}

function persistAuthReturnTo(path: string) {
  const normalized = normalizeReturnTo(path);
  if (normalized === null) {
    return;
  }
  writeStoredReturnTo(normalized);
}

function normalizeReturnTo(path: string) {
  // Reject schemeless or protocol-relative URLs (e.g. `//evil.com`) before
  // parsing — they could otherwise resolve to a different origin.
  if (!path.startsWith("/") || path.startsWith("//")) {
    return null;
  }

  try {
    const parsed = new URL(path, window.location.origin);
    if (parsed.origin !== window.location.origin) {
      return null;
    }
    // Defense-in-depth: never return the user to the callback route, which would
    // create a redirect loop. Use an exact pathname match so we don't
    // overbroadly reject siblings like `/callback-help` if such routes are
    // ever added (and we still rely on `isProtectedReturnTo` as the
    // single-source allowlist below).
    if (parsed.pathname === AUTH_CALLBACK_PATH) {
      return null;
    }
    if (!isProtectedReturnTo(parsed.pathname)) {
      return null;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

function normalizeCallbackErrorDescription(description: string | null) {
  if (!description) {
    return null;
  }
  const trimmed = description.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= MAX_CALLBACK_ERROR_DESCRIPTION_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_CALLBACK_ERROR_DESCRIPTION_LENGTH)}...`;
}

function readStoredReturnTo() {
  return readString(AUTH_RETURN_TO_KEY, "session");
}

function writeStoredReturnTo(path: string) {
  writeString(AUTH_RETURN_TO_KEY, path, "session");
}

function removeStoredReturnTo() {
  removeKey(AUTH_RETURN_TO_KEY, "session");
}
