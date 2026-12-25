import { useCallback, useEffect, useRef, useState } from "react";
import { Globe2, Loader2, Trash2 } from "lucide-react";
import {
  fetchBrowserLogins,
  removeBrowserLogin,
  requestSignedInBrowserLiveTicket,
  type BrowserSavedLogin,
} from "../../api";
import { BrowserLiveDialog } from "../../browser-live/BrowserLiveDialog";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";
import { DS, cx } from "../../design/tokens";
import { Button, Notice, SettingList, SettingRow } from "../../design/primitives";

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Signing the Bridge's browser in to sites, and the logins it saved for agents. */
export function BrowserSignInSection() {
  const [logins, setLogins] = useState<BrowserSavedLogin[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [removingLogin, setRemovingLogin] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const inFlightRef = useRef(false);

  const loadLogins = useCallback(() => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    inFlightRef.current = true;
    setLoadError(null);
    return fetchBrowserLogins()
      .then((value) => {
        if (requestIdRef.current === requestId) setLogins(value);
      }, (reason: unknown) => {
        if (requestIdRef.current === requestId) setLoadError(errorText(reason));
      })
      .finally(() => {
        if (requestIdRef.current === requestId) inFlightRef.current = false;
      });
  }, []);

  useEffect(() => {
    void loadLogins();
  }, [loadLogins]);

  const removeLogin = async (login: BrowserSavedLogin) => {
    setRemovingLogin(login.id);
    setMessage(null);
    setError(null);
    try {
      await removeBrowserLogin(login.id);
      setLogins((current) => current?.filter((other) => other.id !== login.id) ?? current);
      // A list requested before the delete could bring the login back, so ask again after it.
      if (inFlightRef.current) void loadLogins();
      setMessage(`The login for ${login.host} was removed.`);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setRemovingLogin(null);
    }
  };

  const loginsHint = loadError
    ? undefined
    : !logins ? "Loading…" : logins.length > 0 ? "Agents never see the password." : "None yet.";

  return (
    <SettingsSection id={settingsSectionAnchor("browser-sign-in")} title="Browser sign-in">
      <SettingList>
        <SettingRow
          label="Sign in to sites"
          hint="Agents wait while you have it open."
          control={(
            <Button size="sm" onClick={() => setDialogOpen(true)} disabled={dialogOpen} icon={<Globe2 size={12} />}>
              Open
            </Button>
          )}
        />
        <SettingRow label="Saved logins" hint={loginsHint}>
          {loadError && (
            <Notice tone="danger" title="Saved logins could not load"
              action={<Button size="sm" onClick={loadLogins}>Retry</Button>}>
              {loadError}
            </Notice>
          )}
          {logins && logins.length > 0 && (
            <ul className={DS.surface.divided}>
              {logins.map((login) => (
                <li key={login.id} className="flex min-w-0 items-center gap-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className={cx(DS.setting.label, "truncate")}>{login.host}</div>
                    <div className={cx(DS.setting.hint, "truncate")}>
                      {login.failed ? `${login.username} · refused last time; sign in by hand to save again` : login.username}
                    </div>
                  </div>
                  <Button size="sm" variant="ghost" disabled={removingLogin !== null} onClick={() => void removeLogin(login)}
                    icon={removingLogin === login.id ? <Loader2 size={11} className="animate-spin" /> : <Trash2 size={12} />}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </SettingRow>
      </SettingList>

      {dialogOpen && (
        <BrowserLiveDialog
          browserSessionId="signed-in-browser"
          title="Signed-in browser"
          reason="Sign in where agents need access. Only saved logins are kept."
          requestTicket={requestSignedInBrowserLiveTicket}
          onClose={() => {
            setDialogOpen(false);
            loadLogins();
          }}
        />
      )}

      {(message || error) && (
        error
          ? <Notice tone="danger" className="mt-3">{error}</Notice>
          : <p role="status" className={cx(DS.field.help, "mt-3")}>{message}</p>
      )}
    </SettingsSection>
  );
}
