import { type Config, readSecret } from '../config.ts';
import type { Erp } from './erp.ts';
import type { Runtime } from '../runtime.ts';
import { BusinessCentral } from './business-central/business-central.ts';
import { Odoo } from './odoo/odoo.ts';
import { SapBusinessOne } from './sap-business-one/sap-business-one.ts';

export function createErp(config: Config, runtime: Runtime): Erp {
  const options = { customerFilter: config.customers.filter, productFilter: config.products.filter, timeZone: config.timeZone };

  switch (config.erp.type) {
    case 'odoo':
      return new Odoo(runtime, config.erp, readSecret(runtime.env, 'ODOO_API_KEY'), options);
    case 'sapBusinessOne':
      return new SapBusinessOne(runtime, config.erp, readSecret(runtime.env, 'SAP_PASSWORD'), options);
    case 'businessCentral':
      return new BusinessCentral(runtime, config.erp, options);
  }
}
