import { connectors } from '@opensight/query-engine/browser';

export const queryConnector = (id: string) => connectors.find(c => c.id === id && c.implementation === 'query');

/** Service names point at the driver, with no dependency on discovery or AWS access. */
export function databaseOffering(id: string): string {
  switch (id) {
    case 'postgresql': return 'RDS PostgreSQL · Aurora PostgreSQL';
    case 'mysql': return 'RDS MySQL · Aurora MySQL';
    case 'mariadb': return 'RDS MariaDB';
    case 'redshift-manual': return 'Provisioned · Redshift Serverless';
    case 'athena': return 'AWS data catalogs · Federated queries';
    case 'snowflake': return 'Programmatic token · OAuth';
    default: return '';
  }
}
