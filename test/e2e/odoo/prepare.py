import datetime

env['res.config.settings'].create({'group_product_pricelist': True, 'group_uom': True}).execute()
admin = env.ref('base.user_admin')
expiration = datetime.datetime.now() + datetime.timedelta(days=80)
key = env['res.users.apikeys'].with_user(admin)._generate('rpc', 'e2e', expiration)
env.cr.commit()
env.registry.clear_all_caches()
env.registry.signal_changes()
print('ODOO_API_KEY=' + key)
