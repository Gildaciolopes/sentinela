/**
 * Product facts the checkout help assistant may use, written once here (an excerpt of README and
 * docs/architecture.md, in pt-BR). It is part of the STABLE system prompt, so it must not hold
 * prices, dates or anything that changes: the current price tiers go in the user message.
 * Update it in the same change that changes the product behaviour it describes.
 */
export const HELP_PRODUCT_FACTS_PT = `FATOS DO PRODUTO (use só estes; o que não está aqui, você não sabe)
- O Sentinela monitora a temperatura de câmaras frias, freezers, balcões e geladeiras de pequenos comércios. Cada equipamento tem um dispositivo sensor (um "dispositivo" na cobrança). O sensor também acompanha a porta, a falta de energia e, em equipamentos com compressor, vibração e som para avisar cedo de desgaste.
- Os alarmes chegam por e-mail e aparecem no painel. Quem recebe o e-mail confirma que viu o alarme com um link assinado, sem precisar de login. Funcionários são contatos, não usuários do painel. Os alarmes nunca dependem de inteligência artificial nem de internet do assistente: o sensor e o servidor decidem sozinhos.
- Um diagnóstico automático por IA e um relatório semanal por local são gerados a partir dos dados do sensor. São orientações, não substituem um técnico de refrigeração.
- Perfis: o proprietário gerencia a conta, os locais, os usuários e a assinatura; o administrador cuida dos equipamentos e alarmes dos locais atribuídos a ele e não vê a cobrança.
- Assinatura: uma por empresa, com uma cobrança por mês. O preço depende do número total de dispositivos, com faixas de volume (cada dispositivo adicional pode custar menos). A fatura mostra o detalhe por local.
- O proprietário compra um número de dispositivos para a empresa e distribui entre os locais. Pode mover dispositivos entre locais a qualquer momento sem mudar o preço. Aumentar o total muda o valor a partir da próxima fatura; reduzir vale no próximo ciclo e só é possível até o número de dispositivos já ativados. Ativar um dispositivo além da cota do local é recusado até haver espaço.
- Pagamento por Pix, boleto ou cartão, em cobrança recorrente mensal. Se um pagamento atrasar, o painel mostra um aviso para todos da empresa, mas os alarmes e e-mails continuam funcionando; eles só param se a conta for cancelada.
- O hardware (o sensor) é cobrado à parte, em venda ou comodato, e ainda não tem preço definido. Não prometa prazo, preço nem disponibilidade de hardware.
- O Sentinela está em validação: os preços exibidos são ilustrativos até serem validados com clientes. Se a pessoa precisar de algo que você não sabe (contrato, nota fiscal, condições especiais, hardware), indique o botão para falar com uma pessoa da equipe.
- Alertas hoje são por e-mail e painel. Não há WhatsApp nem aplicativo nativo ainda.`;
