from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
import json

@csrf_exempt
def classify_inputs(request):
    if request.method == 'POST':
        data = json.loads(request.body)
        return JsonResponse({'message': 'success'})