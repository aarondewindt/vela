# Ollama model testing snippets

'''
OLLAMA_MAX_LOADED_MODELS=1
docker exec -it ollama-desktop ollama run gpt-oss:20b "Explain the difference between TCP and UDP in approximately 150 words."
docker exec -it ollama-desktop ollama run qwen3:8b "Explain the difference between TCP and UDP in approximately 150 words."

docker exec ollama-desktop ollama list

NAME                    ID              SIZE      MODIFIED    
gpt-oss:20b             f38aa0c53da5    13 GB     2 hours ago    
gemma3:12b              b92b218582c5    8.2 GB    10 days ago    
qwen3:14b               bdbd181c33f2    9.3 GB    10 days ago    
qwen3:8b                500a1f067a9f    5.2 GB    2 weeks ago    
qwen3-embedding:4b      df5bd2e3c74c    2.5 GB    2 weeks ago    
qwen3-embedding:0.6b    ac6da0dfba84    639 MB    2 weeks ago    
llama3.1:8b             46e0c10c039e    4.9 GB    2 weeks ago


for port in 11434; do
  for model in gpt-oss:20b gemma3:12b qwen3:14b qwen3:8b llama3.1:8b; do
    echo "=== Port $port | Model $model ==="

    curl -sS --max-time 360 \
      "http://127.0.0.1:$port/api/generate" \
      -H 'Content-Type: application/json' \
      -d "$(jq -n --arg model "$model" '{
        model: $model,
        prompt: "Explain the difference between TCP and UDP in approximately 150 words.",
        stream: false,
        options: {num_predict: 256}
      }')" |
      jq '{
        total_seconds: (.total_duration / 1e9),
        load_seconds: (.load_duration / 1e9),
        tokens_generated: .eval_count,
        tokens_per_second: (
          if .eval_duration > 0
          then (.eval_count * 1e9 / .eval_duration)
          else null end
        ),
        error
      }'
  done
done
'''