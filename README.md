# Bingo

Cartão de bingo partilhado por dois telemóveis. Quem vê uma previsão acontecer marca a casa e o outro recebe um aviso.

- `public/` é a página. `src/` é o servidor (Cloudflare Worker com um Durable Object por jogo).
- As previsões e os nomes são cifrados no telemóvel. A chave vai no link do convite, depois do `#`, e nunca chega ao servidor.
- O servidor vê apenas quantos goles e a que horas, que é o texto da notificação.
