import datetime

env['res.config.settings'].create({'group_product_pricelist': True, 'group_uom': True}).execute()
admin = env.ref('base.user_admin')
expiration = datetime.datetime.now() + datetime.timedelta(days=80)
reader = env['res.users'].search([('login', '=', 'grula-sales')]) or env['res.users'].create({
    'name': 'Grula sales checks',
    'login': 'grula-sales',
    'group_ids': [(6, 0, [env.ref('base.group_user').id, env.ref('sales_team.group_sale_salesman_all_leads').id])],
})
key = env['res.users.apikeys'].with_user(admin)._generate('rpc', 'e2e', expiration)
sales_key = env['res.users.apikeys'].with_user(reader)._generate('rpc', 'e2e', expiration)
env.cr.commit()
env.registry.clear_all_caches()
env.registry.signal_changes()
print('ODOO_API_KEY=' + key)
print('ODOO_SALES_API_KEY=' + sales_key)
