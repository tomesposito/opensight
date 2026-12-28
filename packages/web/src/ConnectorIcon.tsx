import { athenaIcon, redshiftIcon, snowflakeSymbol } from './connector-artwork.js';

/** The adjacent product name labels the control. Artwork is decorative. */
export function ConnectorIcon({ id }: { id: string }) {
  return <svg width="32" height="32" viewBox="0 0 48 48" aria-hidden="true" focusable="false" data-connector-icon={id}>
    {artwork(id)}
  </svg>;
}

function artwork(id: string) {
  switch (id) {
    case 'snowflake':
      return <path fill="#29B5E8" transform="translate(2.35 2.25)" d={snowflakeSymbol} />;
    case 'athena':
    case 'redshift-manual':
      return <image width="48" height="48" href={id === 'athena' ? athenaIcon : redshiftIcon} />;
    // Original connector illustrations for products with restricted brand assets.
    case 'mysql':
      return <>
        <path fill="#00618A" d="M7 32C9 22 14 16 21 13Q18 8 13 8Q23 4 29 12C36 12 40 16 42 21L47 24Q46 28 37 26L28 25Q30 29 28 33Q23 31 21 26Q15 27 10 34Q11 40 6 43L5 37L1 34Q2 31 7 32Z" />
        <path fill="#48B0CD" d="M11 30Q17 14 32 14Q20 16 17 25ZM27 23Q35 22 44 25L36 25Z" />
        <circle cx="37" cy="20" r="1.35" fill="white" />
        <path fill="#ED8B00" d="M12 40C22 31 29 43 45 33C33 47 23 36 12 40Z" />
      </>;
    case 'postgresql':
      return <g fill="#336791" stroke="white" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round">
        <path d="M20 10C12 3 0 5 2 17L5 31Q8 38 16 31L24 22L32 31Q40 38 43 31L46 17C48 5 36 3 28 10Z" />
        <path d="M16 29L14 37Q20 36 21 29M31 29L33 37Q27 36 26 29" fill="#D6E9F5" />
        <path d="M20 31C16 30 13 27 13 22L11 14C10 0 38 0 37 14L35 22Q35 29 27 31V36C27 40 33 41 38 36C39 46 21 49 20 37Z" />
        <circle cx="18" cy="20.5" r="1.5" fill="white" stroke="none" />
        <circle cx="30" cy="20.5" r="1.5" fill="white" stroke="none" />
        <path d="M22 26H25M22 30H25" fill="none" strokeWidth="1.8" />
      </g>;
    case 'mariadb':
      return <>
        <path fill="#003545" d="M2 30Q6 31 9 34C9 27 12 22 21 19C26 17 26 6 36 6Q42 6 43 10Q49 11 45 15Q43 17 40 17C37 17 38 22 36 27Q34 33 29 35L36 40Q29 43 23 37Q16 41 10 38Q5 43 1 41L5 37Z" />
        <path fill="#34A9AB" d="M13 34Q14 26 23 23Q29 21 30 15C31 30 21 27 13 34ZM24 31Q27 37 32 39Q25 39 21 34Z" />
        <circle cx="37" cy="11.5" r="1.4" fill="white" />
        <path d="M43 15L47 18M41 16L44 21M39.5 16.5L41 22" fill="none" stroke="#003545" strokeWidth="1.2" strokeLinecap="round" />
      </>;
    case 'file':
      return <g fill="#EDF6FF" stroke="#2563AC" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <path d="M9 8Q9 4 13 4H28L39 15V40Q39 44 35 44H13Q9 44 9 40Z" />
        <path d="M28 4V15H39M17 28L24 21L31 28M24 21V36" />
      </g>;
    default:
      return <g fill="none" stroke="currentColor" strokeWidth="3">
        <ellipse cx="24" cy="11" rx="16" ry="6" />
        <path d="M8 11V37C8 45 40 45 40 37V11M8 24C8 32 40 32 40 24" />
      </g>;
  }
}
