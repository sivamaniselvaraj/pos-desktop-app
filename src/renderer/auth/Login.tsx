import { useEffect, useState, type FormEvent } from 'react';
import { skipAppStartTiming } from '../lib/timing';
import { AppLogo } from '../components/AppLogo';
import { Icon } from '../components/Icon';
import { useAuth } from './AuthContext';
import shared from '../styles/shared.module.css';
import styles from './styles/Login.module.css';

interface Props {
  /** Opens the connection setup screen (database URL, auth token, outlet id). */
  onOpenSetup?: () => void;
}

export function Login({ onOpenSetup }: Props = {}) {
  // A screen shown after signing in here is not an \"app start\" time (lib/timing.ts).
  useEffect(() => skipAppStartTiming(), []);
  const { signIn } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const result = await signIn(email.trim(), password);
      if (!result.success) setError(result.error ?? 'Sign in failed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={styles.screen}>
      <form className={styles.card} onSubmit={handleSubmit}>
        <div className={shared.entryBrand}>
          <AppLogo size={40} />
          <span className={shared.entryBrandText}>Virunthagam</span>
        </div>

        <h1 className={shared.entryHeading}>Sign in</h1>
        <p className={shared.entrySub}>Authorized staff only</p>

        <label className={shared.entryField}>
          <span>Email</span>
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@restaurant.com"
            required
            autoFocus
          />
        </label>

        <label className={shared.entryField}>
          <span>Password</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••"
            required
          />
        </label>

        {error && (
          <div className={shared.entryError}>
            <Icon name="error" size={16} />
            {error}
          </div>
        )}

        <button type="submit" className={shared.entrySubmit} disabled={submitting}>
          {submitting ? (
            <Icon name="spinner" size={18} className={shared.entrySpin} />
          ) : (
            <Icon name="lock" size={16} />
          )}
          {submitting ? 'Signing in…' : 'Sign in'}
        </button>

        {onOpenSetup && (
          <button type="button" className={styles.setupLink} onClick={onOpenSetup}>
            <Icon name="settings" size={14} />
            Connection setup
          </button>
        )}
      </form>
    </div>
  );
}
