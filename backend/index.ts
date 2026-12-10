import express, { type Request, type Response } from "express";

const app = express();

app.use(express.json())

app.get("/", (req: Request, res: Response) => {
    res.status(200).send({msg: "Olá, Mundo!"})
});

app.listen(8000, () => {
  console.log("Servidor levantado em http://localhost:8000");
});
