import { useState, type FormEvent } from 'react';
import type { ConnectionInput, DatabaseId } from './connection-client.js';

export const separateSchema = (id: DatabaseId) => id === 'postgresql' || id === 'redshift-manual' || id === 'snowflake';

const identifier = { required: true, maxLength: 255, pattern: '[A-Za-z_][A-Za-z0-9_$]*',
  title: 'Start with a letter or underscore. Use letters, digits, underscores and dollar signs.' };
const secret = { type: 'password', autoComplete: 'new-password', spellCheck: false, maxLength: 8192 } as const;
const ports = { mysql: 3306, mariadb: 3306, postgresql: 5432, 'redshift-manual': 5439 };

export function credentialsFor(id: DatabaseId, form: HTMLFormElement, credentialsOnly: boolean): ConnectionInput {
  const value = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value;
  const text = (name: string) => value(name).trim();
  if (id === 'snowflake') {
    const credentials = { tokenType: text('tokenType'), token: text('token') };
    return credentialsOnly ? credentials : { account: text('account'), warehouse: text('warehouse'), role: text('role'), ...credentials };
  }
  if (id === 'athena') {
    const sessionToken = text('sessionToken');
    const credentials = { accessKeyId: text('accessKeyId'), secretAccessKey: text('secretAccessKey'), ...(sessionToken ? { sessionToken } : {}) };
    return credentialsOnly ? credentials : { region: text('region'), workGroup: text('workGroup'),
      catalog: text('catalog'), outputLocation: text('outputLocation'), ...credentials };
  }
  const credentials = { username: text('username'), password: value('password') };
  return credentialsOnly ? credentials : { host: text('host'), port: ports[id], database: text('database'), ...credentials };
}

function Destination({ id }: { id: DatabaseId }) {
  if (id === 'snowflake') return <>
    <label>Account identifier<input name="account" required maxLength={63} placeholder="myorg-myaccount"
      pattern="[a-zA-Z0-9]+-[a-zA-Z0-9](?:[a-zA-Z0-9\-]*[a-zA-Z0-9])?" title="Enter organization-account without the domain." spellCheck={false} />
      <small>Omit .snowflakecomputing.com and replace underscores with hyphens.</small></label>
    <div className="db-fields">
      <label>Warehouse<input name="warehouse" {...identifier} placeholder="COMPUTE_WH" /></label>
      <label>Role<input name="role" {...identifier} placeholder="ANALYST" /></label>
    </div>
  </>;
  if (id === 'athena') return <>
    <div className="db-fields">
      <label>AWS region<input name="region" required placeholder="us-east-1" spellCheck={false} /></label>
      <label>Workgroup<input name="workGroup" required maxLength={128} placeholder="reporting" /></label>
    </div>
    <div className="db-fields">
      <label>Data catalog<input name="catalog" required defaultValue="AwsDataCatalog" /></label>
      <label>Query result location<input name="outputLocation" required placeholder="s3://bucket/results/" pattern="s3://.+" spellCheck={false} /></label>
    </div>
    <small>Use an existing engine v3 workgroup with a scan limit and its approved S3 result location.</small>
  </>;
  return <>
    <div className="db-fields db-host">
      <label>Host<input name="host" required maxLength={253} placeholder="database.example.com" spellCheck={false} /></label>
      <label>Port<input readOnly value={ports[id]} /></label>
    </div>
    <small>Use a public DNS name reachable from the workspace. OpenSight verifies the server’s TLS certificate.</small>
    <label>Initial database<input name="database" required maxLength={128} defaultValue={id === 'postgresql' ? 'postgres' : id === 'redshift-manual' ? 'dev' : 'information_schema'} />
      <small>Use a database you can sign in to. You can choose a different database next.</small></label>
  </>;
}

function Credentials({ id }: { id: DatabaseId }) {
  const [oauth, setOAuth] = useState(false);
  if (id === 'snowflake') return <>
    <div className="db-fields">
      <label>Token type<select name="tokenType" onChange={event => setOAuth(event.target.value === 'OAUTH')}>
        <option value="PROGRAMMATIC_ACCESS_TOKEN">Programmatic access token</option><option value="OAUTH">OAuth access token</option>
      </select></label>
      <label>Access token<input key={String(oauth)} name="token" required {...secret} placeholder="Paste your token" /></label>
    </div>
    <small>Use a token for the selected role.{' '}
      <a href={oauth ? 'https://docs.snowflake.com/en/developer-guide/sql-api/authenticating' : 'https://docs.snowflake.com/en/user-guide/programmatic-access-tokens#generating-a-programmatic-access-token'}
        target="_blank" rel="noopener noreferrer">{oauth ? 'About Snowflake OAuth' : 'How to generate a token'}</a>
    </small>
  </>;
  if (id === 'athena') return <>
    <div className="db-fields">
      <label>Access key ID<input name="accessKeyId" {...secret} required /></label>
      <label>Secret access key<input name="secretAccessKey" {...secret} required /></label>
    </div>
    <label>Session token<input name="sessionToken" {...secret} placeholder="Required for temporary AWS credentials" /></label>
  </>;
  return <div className="db-fields">
    <label>Username<input name="username" autoComplete="off" required maxLength={256} spellCheck={false} /></label>
    <label>Password<input name="password" {...secret} required /></label>
  </div>;
}

export function ConnectionForm({ id, formId, busy, update = false, onSubmit }: {
  id: DatabaseId; formId: string; busy: boolean; update?: boolean; onSubmit(event: FormEvent<HTMLFormElement>): void;
}) {
  return <form id={formId} method="post" autoComplete="off" onSubmit={onSubmit}>
    {!update && <fieldset disabled={busy}>
      <legend>Connection details</legend>
      <Destination id={id} />
    </fieldset>}
    <fieldset disabled={busy}>
      <legend>{update ? 'New credentials' : 'Authentication'}</legend>
      <Credentials id={id} />
      <small>{id === 'athena' ? 'Limit access to the required data, workgroup and results location.' : 'Use a read-only database account.'} Your credentials are encrypted when saved and available only to you.</small>
    </fieldset>
    <label className="db-consent"><input type="checkbox" name="consent" required disabled={busy} />
      <span>{update ? 'I authorize testing the new credentials and future reads. My provider may charge for these operations.'
        : 'I authorize the connection test, catalog lookups and future reads. My provider may charge for these operations.'}</span>
    </label>
  </form>;
}
